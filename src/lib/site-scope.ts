// One website ("site" = a row in public.companies) per database client.
//
// The service role bypasses Row Level Security, so the runner and the server actions that use it must limit
// every query to the site they work on themselves. scopeToSite() does that in one place:
//   * every request carries the x-company-id header, so database functions and column defaults use the site;
//   * reads, updates and deletes of site tables are filtered by company_id, and inserts/upserts get it set;
//   * child tables (no company_id column) are read through their parent row, and writes to them are checked
//     against the parent first. Updating or deleting child rows directly is refused: go through the parent.
// No server-only imports: the runner bundle uses this too.
import { createClient, type SupabaseClient, type SupabaseClientOptions } from "@supabase/supabase-js";

export const SITE_HEADER = "x-company-id";
export const SITE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Tables with a company_id column (kept in step with the database by tests/db/site-scope.test.ts). */
export const SITE_TABLES = [
  "activity_logs", "ai_conversations", "ai_readiness_checks", "ai_visibility_checks", "ai_visibility_prompts", "api_usage",
  "approval_events", "backlink_domain_reviews", "backlink_opportunities", "brand_mentions", "cannibalization_dismissals", "cannibalization_fixes",
  "change_requests", "citation_sources", "competitor_ignored_domains", "competitor_pages", "competitors", "domain_metrics_history",
  "ga4_daily_events", "ga4_daily_landing", "ga4_daily_notset", "gbp_daily_metrics", "gbp_posts", "gbp_profile", "gbp_reviews",
  "gsc_daily_site", "gsc_queries", "gsc_sync_state", "index_submissions", "internal_link_suggestions", "job_alerts", "keyword_ideas",
  "pagespeed_results", "referring_domains", "research_runs", "scheduled_tasks", "seo_keywords", "seo_opportunity_status", "seo_pages",
  "seo_recommendations", "seo_reports", "seo_settings", "sitemap_snapshots",
] as const;

/** Tables without company_id: they belong to the site of their parent row (foreign key column → parent table). */
export const CHILD_TABLES: Record<string, { fk: string; parent: (typeof SITE_TABLES)[number] }> = {
  ai_messages: { fk: "conversation_id", parent: "ai_conversations" },
  audit_issues: { fk: "page_id", parent: "seo_pages" },
  competitor_analyses: { fk: "keyword_id", parent: "seo_keywords" },
  competitor_keyword_positions: { fk: "competitor_id", parent: "competitors" },
  competitor_link_pages: { fk: "competitor_id", parent: "competitors" },
  competitor_linking_domains: { fk: "competitor_id", parent: "competitors" },
  content_drafts: { fk: "page_id", parent: "seo_pages" },
  gsc_daily_page: { fk: "page_id", parent: "seo_pages" },
  gsc_daily_query: { fk: "query_id", parent: "gsc_queries" },
  gsc_daily_query_page: { fk: "query_id", parent: "gsc_queries" },
  gsc_keyword_device_daily: { fk: "keyword_id", parent: "seo_keywords" },
  index_status_history: { fk: "page_id", parent: "seo_pages" },
  keyword_rank_history: { fk: "keyword_id", parent: "seo_keywords" },
  page_audits: { fk: "page_id", parent: "seo_pages" },
  page_content: { fk: "page_id", parent: "seo_pages" },
  page_links: { fk: "source_page_id", parent: "seo_pages" },
  serp_results: { fk: "keyword_id", parent: "seo_keywords" },
};

/** Tables shared by all sites. */
export const SHARED_TABLES = ["companies", "profiles"] as const;

const siteTables = new Set<string>(SITE_TABLES);
const RAW = Symbol.for("site-scope.raw");

/** A service-role client limited to one site (see scopeToSite). */
export type SiteClient = SupabaseClient & { readonly siteId: string; readonly [RAW]: SupabaseClient };
const SCOPE_ALIAS = "site_scope";

type Row = Record<string, unknown>;
type AnyBuilder = { then: PromiseLike<unknown>["then"] } & Record<string, unknown>;
const failure = (message: string) => ({ data: null, error: { message, details: "", hint: "", code: "site_scope" }, count: null, status: 403, statusText: "Forbidden" });

/**
 * Delays a builder's request until check() resolves; when check() returns an error message, the request is not
 * sent and the result is a PostgREST-style error. Chained calls (.select(), .single(), …) keep the check.
 */
function gate<B extends object>(builder: B, check: () => Promise<string | null>): B {
  const wrap = (b: object): object => new Proxy(b, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "then") {
        return (onfulfilled?: (v: unknown) => unknown, onrejected?: (e: unknown) => unknown) =>
          check().then((problem) => problem
            ? Promise.resolve(failure(problem)).then(onfulfilled, onrejected)
            : (value as AnyBuilder["then"]).call(target, onfulfilled, onrejected), onrejected);
      }
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = (value as (...a: unknown[]) => unknown).apply(target, args);
        return out && typeof out === "object" && "then" in (out as object) ? wrap(out as object) : out;
      };
    },
  });
  return wrap(builder) as B;
}

const rowsOf = (values: unknown): Row[] => (Array.isArray(values) ? values : [values]) as Row[];

function withSite(values: unknown, siteId: string): unknown {
  const set = (r: Row) => ({ ...r, company_id: siteId });
  return Array.isArray(values) ? values.map(set) : set(values as Row);
}

/**
 * The client, limited to one site. Use the result everywhere a service-role client is used; the site's id is
 * on `.siteId`. `client` must already send the site header (createSiteServiceClient does).
 */
export function scopeToSite(client: SupabaseClient, siteId: string): SiteClient {
  if (!SITE_ID_RE.test(siteId)) throw new Error("scopeToSite: not a site id");

  /** True when every id belongs to a row of the parent table in this site. */
  const parentsInSite = async (parent: string, ids: unknown[]): Promise<boolean> => {
    const wanted = [...new Set(ids.filter((v) => v != null).map(String))];
    if (!wanted.length) return true;
    for (let i = 0; i < wanted.length; i += 200) {
      const part = wanted.slice(i, i + 200);
      const { data, error } = await client.from(parent).select("id").in("id", part).eq("company_id", siteId);
      if (error || (data ?? []).length !== part.length) return false;
    }
    return true;
  };

  const from = (table: string) => {
    const qb = client.from(table);
    if (siteTables.has(table)) {
      return new Proxy(qb, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          const call = (...a: unknown[]) => (value as (...x: unknown[]) => AnyBuilder).apply(target, a);
          switch (prop) {
            case "select": return (...a: unknown[]) => (call(...a) as unknown as { eq: (c: string, v: string) => unknown }).eq("company_id", siteId);
            case "update": return (values: Row, ...a: unknown[]) => {
              const rest = { ...values }; delete rest.company_id;
              return (call(rest, ...a) as unknown as { eq: (c: string, v: string) => unknown }).eq("company_id", siteId);
            };
            case "delete": return (...a: unknown[]) => (call(...a) as unknown as { eq: (c: string, v: string) => unknown }).eq("company_id", siteId);
            case "insert": case "upsert": return (values: unknown, ...a: unknown[]) => call(withSite(values, siteId), ...a);
            default: return value.bind(target);
          }
        },
      });
    }
    const child = CHILD_TABLES[table];
    if (child) {
      return new Proxy(qb, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          const call = (...a: unknown[]) => (value as (...x: unknown[]) => AnyBuilder).apply(target, a);
          switch (prop) {
            case "select": return (columns?: string, ...a: unknown[]) => {
              const cols = `${columns?.trim() || "*"},${SCOPE_ALIAS}:${child.parent}!${child.fk}!inner()`;
              return (call(cols, ...a) as unknown as { eq: (c: string, v: string) => unknown }).eq(`${SCOPE_ALIAS}.company_id`, siteId);
            };
            case "insert": case "upsert": return (values: unknown, ...a: unknown[]) =>
              gate(call(values, ...a), async () => (await parentsInSite(child.parent, rowsOf(values).map((r) => r[child.fk])))
                ? null : `${table}: the ${child.parent} row is not part of this site`);
            case "update": case "delete": return () => {
              throw new Error(`${table}: update or delete these rows with scopedChildWrite() after checking their ${child.parent} row`);
            };
            default: return value.bind(target);
          }
        },
      });
    }
    return qb;   // shared tables (companies, profiles)
  };

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "from") return from;
      if (prop === "siteId") return siteId;
      if (prop === RAW) return target;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as SiteClient;
}

/**
 * Updates or deletes child-table rows of one parent row, after checking that the parent belongs to the site.
 * `write` gets the unscoped table, so it must itself limit the rows to that parent (or to ids read through it).
 * Example: scopedChildWrite(db, "content_drafts", pageId, (t) => t.update({ … }).eq("page_id", pageId).eq("id", draftId))
 */
export async function scopedChildWrite<T>(
  db: SiteClient, table: keyof typeof CHILD_TABLES, parentId: string,
  write: (table: ReturnType<SupabaseClient["from"]>) => PromiseLike<T>,
): Promise<T | ReturnType<typeof failure>> {
  const child = CHILD_TABLES[table];
  const { data, error } = await db.from(child.parent).select("id").eq("id", parentId).maybeSingle();
  if (error || !data) return failure(`${table}: the ${child.parent} row is not part of this site`);
  return await write(db[RAW].from(table));
}

/** A service-role client for one site: sends the site header and limits every table query to the site. */
export function createSiteServiceClient(url: string, key: string, siteId: string, options: SupabaseClientOptions<"public"> = {}) {
  if (!SITE_ID_RE.test(siteId)) throw new Error("createSiteServiceClient: not a site id");
  const raw = createClient(url, key, {
    ...options,
    auth: { persistSession: false, autoRefreshToken: false, ...options.auth },
    global: { ...options.global, headers: { ...options.global?.headers, [SITE_HEADER]: siteId } },
  });
  return scopeToSite(raw, siteId);
}

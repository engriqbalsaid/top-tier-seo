// Several websites in one portal: every site sees and changes only its own data.
//
// The current site comes from the x-company-id request header (PostgREST) or the app.company_id setting.
// Top Tier (…0001) is the default; Rapid Plumbers (…0002) and AC Experts (…0003) are added by the migration.
// The generic tests below seed Top Tier data marked "leakmarker" and then call every function as another site.
import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

const TOP = "00000000-0000-0000-0000-000000000001";
const RAPID = "00000000-0000-0000-0000-000000000002";
const AC = "00000000-0000-0000-0000-000000000003";
const NONE = "00000000-0000-0000-0000-000000000000";

// Fixed ids of the seeded Top Tier rows, so function calls get the same arguments before and after seeding.
const P1 = "a0000000-0000-0000-0000-000000000001";
const P2 = "a0000000-0000-0000-0000-000000000002";
const K1 = "b0000000-0000-0000-0000-000000000001";
const C1 = "c0000000-0000-0000-0000-000000000001";
const Q1 = "d0000000-0000-0000-0000-000000000001";
const CR = "e0000000-0000-0000-0000-000000000001";
const RUN = "f0000000-0000-0000-0000-000000000001";

let db: PGlite;
let admin: string;

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

/** Runs fn with the given current site (null = no setting, i.e. the default). */
async function onSite<T>(site: string | null, fn: () => Promise<T>): Promise<T> {
  await db.query("select set_config('app.company_id', $1, false)", [site ?? ""]);
  try { return await fn(); } finally { await db.query("select set_config('app.company_id', '', false)"); }
}
/** Like onSite, but through the PostgREST request header instead of the setting. */
async function withHeader<T>(site: string, fn: () => Promise<T>): Promise<T> {
  await db.query("select set_config('request.headers', $1, false)", [JSON.stringify({ "x-company-id": site })]);
  try { return await fn(); } finally { await db.query("select set_config('request.headers', '', false)"); }
}
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asAdmin = <T>(fn: () => Promise<T>) => as(db, "authenticated", admin, fn);

const seedSql = (admin: string) => `
  insert into public.seo_pages (id, url, path, locale, page_type, title) values
    ('${P1}', 'https://www.toptiertechservices.com/leakmarker', '/leakmarker', 'en', 'service', 'leakmarker page'),
    ('${P2}', 'https://www.toptiertechservices.com/leakmarker-2', '/leakmarker-2', 'en', 'service', 'leakmarker page 2');
  insert into public.seo_keywords (id, keyword, normalized, locale, tracked, target_page_id)
    values ('${K1}', 'leakmarker ac', 'leakmarker ac', 'en', true, '${P1}');
  insert into public.competitors (id, domain, active) values ('${C1}', 'leakmarker-rival.com', true);
  insert into public.gsc_queries (id, query, locale, first_seen_on) values ('${Q1}', 'leakmarker query', 'en', current_date - 30);

  insert into public.gsc_daily_site (date, device, clicks, impressions, position)
    select current_date - g, 'MOBILE', 7, 700, 4.5 from generate_series(3, 40) g;
  insert into public.gsc_daily_page (date, page_id, clicks, impressions, position)
    select current_date - g, p, 7, 700, 4.5 from generate_series(3, 40) g, unnest(array['${P1}', '${P2}']::uuid[]) p;
  insert into public.gsc_daily_query (date, query_id, clicks, impressions, position)
    select current_date - g, '${Q1}', 7, 700, 4.5 from generate_series(3, 40) g;
  insert into public.gsc_daily_query_page (date, query_id, page_id, clicks, impressions, position)
    select current_date - g, '${Q1}', p, 7, 700, 4.5 from generate_series(3, 40) g, unnest(array['${P1}', '${P2}']::uuid[]) p;
  insert into public.gsc_keyword_device_daily (keyword_id, date, device, clicks, impressions, position)
    select '${K1}', current_date - g, 'MOBILE', 7, 700, 4.5 from generate_series(3, 40) g;
  insert into public.keyword_rank_history (keyword_id, checked_on, position, ranking_url, page_id, device, source)
    select '${K1}', current_date - g, 3, 'https://www.toptiertechservices.com/leakmarker', '${P1}', 'desktop', 'serper' from generate_series(0, 40) g;
  insert into public.serp_results (keyword_id, checked_on, position, url, domain)
    select '${K1}', current_date - g, pos, 'https://' || d || '/leakmarker', d
    from generate_series(0, 10) g, (values (1, 'leakmarker-rival.com'), (2, 'leakmarker-other.com'), (3, 'toptiertechservices.com')) v(pos, d);
  insert into public.competitor_keyword_positions (competitor_id, keyword_id, checked_on, position)
    select '${C1}', '${K1}', current_date - g, 1 from generate_series(0, 10) g;
  insert into public.competitor_linking_domains (competitor_id, domain, last_seen_on) values ('${C1}', 'leakmarker-links.com', current_date);
  insert into public.competitor_link_pages (competitor_id, source_domain, source_url, fetched_on)
    values ('${C1}', 'leakmarker-links.com', 'https://leakmarker-links.com/a', current_date);
  insert into public.competitor_pages (url, domain, title) values ('https://leakmarker-rival.com/x', 'leakmarker-rival.com', 'leakmarker');
  insert into public.competitor_ignored_domains (domain) values ('leakmarker-ignored.com');
  insert into public.referring_domains (domain, first_seen_on, last_seen_on) values ('leakmarker-ref.com', current_date - 60, current_date);
  insert into public.backlink_opportunities (domain) values ('leakmarker-opp.com');
  insert into public.backlink_domain_reviews (domain, decision) values ('leakmarker-ref.com', 'disavow');
  insert into public.domain_metrics_history (domain, snapshot_date) values ('toptiertechservices.com', current_date), ('leakmarker-rival.com', current_date);

  insert into public.ga4_daily_landing (date, landing_path, channel_group, sessions, engaged_sessions, total_users, key_events)
    select current_date - g, '/leakmarker', 'Organic Search', 70, 50, 60, 3 from generate_series(3, 40) g;
  insert into public.ga4_daily_events (date, event_name, landing_path, page_path, events)
    select current_date - g, 'phone_click', '/leakmarker', '/leakmarker', 3 from generate_series(3, 40) g;
  insert into public.ga4_daily_notset (date, event_name, events, sessions)
    select current_date - g, 'phone_click', 3, 2 from generate_series(3, 40) g;
  insert into public.gbp_daily_metrics (date, metric, value)
    select current_date - g, 'CALL_CLICKS', 9 from generate_series(3, 40) g;
  insert into public.gbp_reviews (review_id, create_time, star_rating, comment) values ('leakmarker-review', now() - interval '3 days', 5, 'leakmarker');
  insert into public.gbp_posts (post_name, summary) values ('leakmarker-post', 'leakmarker');
  insert into public.gbp_profile (account_name, location_name) values ('accounts/1', 'locations/1');

  insert into public.page_audits (page_id) values ('${P1}'), ('${P2}');
  insert into public.audit_issues (page_id, issue_code, severity) values ('${P1}', 'missing_h1', 'warning');
  insert into public.page_links (source_page_id, target_url, target_page_id) values ('${P1}', 'https://www.toptiertechservices.com/leakmarker-2', '${P2}');
  insert into public.page_content (page_id) values ('${P1}');
  insert into public.index_status_history (page_id) values ('${P1}');
  insert into public.pagespeed_results (page_id) values ('${P1}');
  insert into public.internal_link_suggestions (source_page_id, target_page_id, anchor_text) values ('${P1}', '${P2}', 'leakmarker');

  insert into public.change_requests (id, title, changes, created_by) values ('${CR}', 'leakmarker change', '[{"field":"title"}]', '${admin}');
  insert into public.seo_recommendations (source, title, dedupe_key) values ('system', 'leakmarker rec', 'leakmarker');
  insert into public.activity_logs (actor_type, module, action) values ('system', 'leakmarker', 'seed');
  insert into public.research_runs (id, module, trigger, status, started_at, finished_at)
    values ('${RUN}', 'leakmarker', 'test', 'failed', now() - interval '1 hour', now());
  insert into public.api_usage (usage_date, provider, cost_usd) values (current_date, 'anthropic', 1.23);
  insert into public.ai_visibility_prompts (prompt, locale) values ('leakmarker prompt about ac', 'en');
  insert into public.keyword_ideas (keyword, normalized, locale) values ('leakmarker idea', 'leakmarker idea', 'en');
  insert into public.citation_sources (name, category) values ('leakmarker directory', 'directory');
  insert into public.cannibalization_dismissals (query_id) values ('${Q1}');
  insert into public.seo_opportunity_status (query_id) values ('${Q1}');
  insert into public.index_submissions (url, channel, status) values ('https://www.toptiertechservices.com/leakmarker', 'indexnow', 'sent');
  insert into public.job_alerts (task_key, failures, reason) values ('leakmarker', 3, 'leakmarker');
  insert into public.seo_reports (period_type, period_start, period_end) values ('weekly', current_date - 7, current_date);
  insert into public.sitemap_snapshots (url_count) values (2);
  insert into public.content_drafts (page_id, en, ar) values ('${P1}', '{"title":"leakmarker"}', '{}');
`;

/** A text fingerprint of every Top Tier row (and of the child rows of Top Tier parents), to prove nothing changed. */
async function topTierFingerprint(): Promise<Record<string, string>> {
  const tables = await q<{ t: string; has: boolean }>(`
    select c.table_name as t, bool_or(c.column_name = 'company_id') as has
    from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.table_name not in ('companies', 'profiles')
    group by 1 order by 1`);
  const out: Record<string, string> = {};
  for (const { t, has } of tables) {
    const where = has ? `where x.company_id = '${TOP}'` : "";
    const [{ h }] = await q<{ h: string }>(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from public.${t} x ${where}`);
    out[t] = h;
  }
  return out;
}

interface Fn { name: string; args: { name: string; type: string; hasDefault: boolean }[]; volatile: boolean }
async function listFunctions(): Promise<Fn[]> {
  const rows = await q<{ name: string; names: string[] | null; types: string[]; nargs: number; ndefaults: number; vol: string }>(`
    select p.proname as name, p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types,
           p.pronargs as nargs, p.pronargdefaults as ndefaults, p.provolatile as vol
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.prorettype <> 'trigger'::regtype
    order by 1`);
  return rows.map((r) => ({
    name: r.name,
    volatile: r.vol === "v",
    args: r.types.map((type, i) => ({ name: r.names?.[i] ?? `a${i}`, type, hasDefault: i >= r.nargs - r.ndefaults })),
  }));
}

/** Arguments that point at Top Tier's seeded rows wherever a function takes an id or a domain. */
function argFor(fn: Fn, a: Fn["args"][number]): string {
  const n = a.name;
  switch (a.type) {
    case "uuid": return n.includes("keyword") ? `'${K1}'` : n.includes("competitor") ? `'${C1}'` : n === "p_id" ? `'${RUN}'` : n === "p_user" ? "null" : `'${P1}'`;
    case "uuid[]": return `array['${P1}', '${P2}']::uuid[]`;
    case "date": return n.includes("to") ? "current_date" : "current_date - 60";
    case "integer": case "bigint": return n.includes("limit") || n.includes("max") ? "100" : n.includes("min") ? "1" : "28";
    case "numeric": return "0";
    case "boolean": return fn.volatile ? "true" : "false";
    case "jsonb": return n === "p" || n === "p_result" || n === "p_audit" || n === "p_found" || n === "p_counts" || n === "p_content" ? "'{}'::jsonb" : "'[]'::jsonb";
    case "text[]": return "'{}'::text[]";
    case "text":
      if (n.includes("domain")) return "'leakmarker-rival.com'";
      if (n.includes("locale") || n.includes("channel")) return "null";
      if (n.includes("url")) return "'https://www.toptiertechservices.com/leakmarker'";
      if (n.includes("path")) return "'/leakmarker'";
      if (n === "p_kind") return "'page'";
      if (n === "p_status") return "'failed'";
      return "'leakmarker'";
    default: return "null";
  }
}
/** Works for scalar and set-returning functions alike: every row, as one JSON text. */
const callSql = (fn: Fn) =>
  `select coalesce(jsonb_agg(to_jsonb(x)), '[]')::text as r from public.${fn.name}(${fn.args.map((a) => argFor(fn, a)).join(", ")}) x`;

/** Every read-only function's result as the given site (errors count as results too). */
async function readAll(site: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const fn of (await listFunctions()).filter((f) => !f.volatile)) {
    out[fn.name] = await onSite(site, () => svc(async () => {
      try { return (await q<{ r: string | null }>(callSql(fn)))[0].r ?? "null"; } catch (e) { return `error: ${(e as Error).message}`; }
    }));
  }
  return out;
}

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
}, 120_000);

describe("current site", () => {
  it("is Top Tier without a header or setting", async () => {
    const [{ id }] = await q<{ id: string }>("select public.default_company_id() as id");
    expect(id).toBe(TOP);
  });
  it("follows the x-company-id header and the app.company_id setting", async () => {
    expect(await withHeader(RAPID, async () => (await q<{ id: string }>("select public.default_company_id() as id"))[0].id)).toBe(RAPID);
    expect(await withHeader(AC.toUpperCase(), async () => (await q<{ id: string }>("select public.default_company_id() as id"))[0].id)).toBe(AC);
    expect(await onSite(AC, async () => (await q<{ id: string }>("select public.default_company_id() as id"))[0].id)).toBe(AC);
  });
  it("is no site at all for an unknown or malformed id (never falls back to Top Tier)", async () => {
    for (const bad of ["11111111-1111-1111-1111-111111111111", "not-a-uuid", "' or 1=1 --"]) {
      expect(await withHeader(bad, async () => (await q<{ id: string }>("select public.default_company_id() as id"))[0].id)).toBe(NONE);
    }
  });
  it("lists the three sites with their settings", async () => {
    const sites = await q<{ id: string; slug: string; domain: string; github_repo: string }>(
      "select id, slug, domain, github_repo from public.companies order by sort_order");
    expect(sites).toEqual([
      { id: TOP, slug: "top-tier", domain: "toptiertechservices.com", github_repo: "engriqbalsaid/top-tier" },
      { id: RAPID, slug: "rapid-plumbers-dubai", domain: "rapidplumbersdubai.com", github_repo: "engriqbalsaid/rapid-plumbers-dubai" },
      { id: AC, slug: "ac-experts-dubai", domain: "acexpertsdubai.com", github_repo: "engriqbalsaid/ac-experts-dubai" },
    ]);
    const settings = await q<{ company_id: string; site_url: string; locales: string[]; gsc_site_url: string | null }>(
      "select company_id, site_url, locales, gsc_site_url from public.seo_settings order by company_id");
    expect(settings).toEqual([
      { company_id: TOP, site_url: "https://www.toptiertechservices.com/", locales: ["en", "ar"], gsc_site_url: "sc-domain:toptiertechservices.com" },
      { company_id: RAPID, site_url: "https://rapidplumbersdubai.com/", locales: ["en"], gsc_site_url: null },
      { company_id: AC, site_url: "https://acexpertsdubai.com/", locales: ["en"], gsc_site_url: null },
    ]);
    // the new sites' scheduled jobs (SQL 15) all start switched off
    expect(await q("select 1 from public.scheduled_tasks where company_id <> $1 and enabled", [TOP])).toEqual([]);
  });
});

describe("isolation between sites", () => {
  let before: Record<string, string>;

  it("seeds Top Tier data after recording what another site sees", async () => {
    before = await readAll(RAPID);
    await db.exec(seedSql(admin));
    const [{ n }] = await q<{ n: number }>("select count(*)::int as n from public.seo_pages where company_id = $1", [TOP]);
    expect(n).toBe(2);
  }, 120_000);

  it("Top Tier's functions see the seeded data (so the check below is not vacuous)", async () => {
    const [top, other] = [await readAll(TOP), await readAll(RAPID)];
    const same = Object.keys(top).filter((n) => top[n] === other[n]);

    expect(Object.keys(top).length - same.length).toBeGreaterThan(40);
  }, 120_000);

  it("every read function returns the same for another site before and after Top Tier's data exists", async () => {
    const after = await readAll(RAPID);
    const leaks = Object.keys(after).filter((n) => after[n] !== before[n]).map((n) => `${n}: ${after[n].slice(0, 300)}`);
    expect(leaks).toEqual([]);
  }, 120_000);

  it("signed-in users only see the current site's rows", async () => {
    const tables = await q<{ t: string }>(`select table_name as t from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE' and table_name not in ('companies', 'profiles') order by 1`);
    const seenTop: string[] = [];
    for (const { t } of tables) {
      const [{ n }] = await asAdmin(() => q<{ n: number }>(`select count(*)::int as n from public.${t}`));
      if (n > 0) seenTop.push(t);
      const [{ m }] = await withHeader(RAPID, () => asAdmin(() => q<{ m: number }>(`select count(*)::int as m from public.${t}`)));
      // Rapid Plumbers' own rows only: its settings row, its (switched off) scheduled jobs and the log of its settings
      // set up by the migrations
      const [{ own }] = await q<{ own: number }>(`select count(*)::int as own from public.${t} x
        where to_jsonb(x) ->> 'company_id' = '${RAPID}'`);
      expect(m, t).toBe(own);
      if (t === "seo_settings") expect(m, t).toBe(1);
      else if (t === "scheduled_tasks") expect(m, t).toBeGreaterThan(9);
      else if (t !== "activity_logs") expect(m, t).toBe(0);
    }
    expect(seenTop).toEqual(expect.arrayContaining(["seo_pages", "gsc_daily_page", "keyword_rank_history", "serp_results", "page_links"]));
  });

  it("a signed-in user cannot write rows into another site", async () => {
    await expect(withHeader(RAPID, () => asAdmin(() =>
      q(`insert into public.seo_keywords (keyword, normalized, company_id) values ('x', 'x', '${TOP}')`)))).rejects.toThrow(/row-level security/);
    await expect(withHeader(RAPID, () => asAdmin(() =>
      q(`insert into public.keyword_rank_history (keyword_id, checked_on, position, device, source) values ('${K1}', current_date, 1, 'mobile', 'serper')`)))).rejects.toThrow(/row-level security/);
    const upd = await withHeader(RAPID, () => asAdmin(() => q(`update public.seo_keywords set tracked = false where id = '${K1}' returning id`)));
    expect(upd).toEqual([]);
    const del = await withHeader(RAPID, () => asAdmin(() => q(`delete from public.competitors where id = '${C1}' returning id`)));
    expect(del).toEqual([]);
    // a new row lands in the current site
    const [{ company_id }] = await withHeader(RAPID, () => asAdmin(() =>
      q<{ company_id: string }>(`insert into public.seo_keywords (keyword, normalized) values ('blocked drain', 'blocked drain') returning company_id`)));
    expect(company_id).toBe(RAPID);
    await q("delete from public.seo_keywords where company_id = $1", [RAPID]);
  });

  it("no function changes Top Tier's data when run as another site, even when given Top Tier's ids", async () => {
    const fp = await topTierFingerprint();
    const skip = new Set(["set_user_role"]);   // roles are global, not per site
    for (const fn of (await listFunctions()).filter((f) => f.volatile && !skip.has(f.name))) {
      await onSite(RAPID, () => svc(async () => { try { await q(callSql(fn)); } catch { /* refusing is fine */ } }));
    }
    expect(await topTierFingerprint()).toEqual(fp);
  }, 120_000);

  it("a sitemap import for another site adds its pages there and leaves Top Tier's pages alone", async () => {
    const entries = [{ url: "https://acexpertsdubai.com/ac-repair", path: "/ac-repair", locale: "en", page_type: "service" }];
    await onSite(AC, () => svc(() => q("select public.ingest_sitemap($1::jsonb, $2)", [JSON.stringify(entries), ["https://acexpertsdubai.com/sitemap.xml"]])));
    const rows = await q<{ company_id: string; n: number }>("select company_id, count(*)::int as n from public.seo_pages group by 1 order by 1");
    expect(rows).toEqual([{ company_id: TOP, n: 2 }, { company_id: AC, n: 1 }]);
    // Top Tier's pages are not in AC Experts' sitemap, but they are not marked as removed
    const top = await q<{ removed: boolean }>("select removed_at is not null as removed from public.seo_pages where company_id = $1", [TOP]);
    expect(top).toEqual([{ removed: false }, { removed: false }]);
    // an empty sitemap is refused before anything changes
    await expect(onSite(AC, () => svc(() => q("select public.ingest_sitemap('[]'::jsonb, '{}')")))).rejects.toThrow(/empty/);
  });
});

describe("the portal's list of site tables (src/lib/site-scope.ts)", () => {
  it("matches the database: every table is a site table, a child of one, or shared", async () => {
    const { SITE_TABLES, CHILD_TABLES, SHARED_TABLES } = await import("@/lib/site-scope");
    const rows = await q<{ t: string; has: boolean }>(`
      select c.table_name as t, bool_or(c.column_name = 'company_id') as has
      from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE' group by 1 order by 1`);
    expect(rows.filter((r) => r.has).map((r) => r.t)).toEqual([...SITE_TABLES].sort());
    expect(rows.filter((r) => !r.has).map((r) => r.t)).toEqual([...Object.keys(CHILD_TABLES), ...SHARED_TABLES].sort());
    const fks = await q<{ child: string; col: string; parent: string }>(`
      select con.conrelid::regclass::text as child, a.attname as col, con.confrelid::regclass::text as parent
      from pg_constraint con join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
      where con.contype = 'f' and con.connamespace = 'public'::regnamespace`);
    for (const [child, { fk, parent }] of Object.entries(CHILD_TABLES)) {
      expect(fks, child).toContainEqual({ child, col: fk, parent });
    }
  });
});

describe("per-site settings (SQL 14)", () => {
  it("has a business description for every site, editable by admins of that site only", async () => {
    const rows = await q<{ company_id: string; s: string }>("select company_id, business_summary as s from public.seo_settings order by company_id");
    expect(rows.map((r) => r.company_id)).toEqual([TOP, RAPID, AC]);
    expect(rows[0].s).toMatch(/^Top Tier Technical Services LLC .*Arabic under \/ar/s);
    expect(rows[1].s).toMatch(/^Rapid Plumbers Dubai .*English only/s);
    expect(rows[2].s).toMatch(/^AC Experts Dubai .*English only/s);
    const updated = await withHeader(AC, () => asAdmin(() =>
      q<{ company_id: string }>("update public.seo_settings set business_summary = business_summary || ' Updated.' returning company_id")));
    expect(updated).toEqual([{ company_id: AC }]);
    // the change is logged on AC Experts, not on the site of the request's default
    const [log] = await q<{ company_id: string }>(
      "select company_id from public.activity_logs where action = 'settings.updated' and details -> 'changes' ? 'business_summary' order by created_at desc limit 1");
    expect(log.company_id).toBe(AC);
  });

  it("publishes changes for Top Tier only: a change request for another site is refused on every path", async () => {
    const insert = (site: string | null) => onSite(site, () => svc(() => q<{ company_id: string }>(
      `insert into public.change_requests (title, changes, created_by) values ('New title', '[{"field":"title"}]', '${admin}') returning company_id`)));
    await expect(insert(RAPID)).rejects.toThrow(/not set up for this website/);
    await expect(insert(AC)).rejects.toThrow(/not set up for this website/);
    await expect(withHeader(RAPID, () => asAdmin(() => q(
      `insert into public.change_requests (title, changes, created_by) values ('New title', '[{"field":"title"}]', '${admin}')`)))).rejects.toThrow(/not set up for this website/);
    expect(await insert(null)).toEqual([{ company_id: TOP }]);
    expect(await q("select id, publishing_enabled from public.companies where publishing_enabled order by id")).toEqual([{ id: TOP, publishing_enabled: true }]);
  });
});

describe("scheduled jobs for every site (SQL 15)", () => {
  const MIGRATION = "supabase/migrations/20270831000001_site_schedules.sql";

  it("gives every site Top Tier's jobs and schedules, all switched off", async () => {
    const rows = await q<{ company_id: string; task_key: string; schedule: string; enabled: boolean }>(
      "select company_id, task_key, schedule, enabled from public.scheduled_tasks order by company_id, task_key");
    const of = (site: string) => rows.filter((r) => r.company_id === site);
    const top = of(TOP);
    expect(top.length).toBeGreaterThan(9);
    for (const site of [RAPID, AC]) {
      expect(of(site).map((r) => [r.task_key, r.schedule]), site).toEqual(top.map((r) => [r.task_key, r.schedule]));
      expect(of(site).every((r) => !r.enabled), site).toBe(true);
    }
    // each site sees its own list only
    const seen = await withHeader(AC, () => asAdmin(() => q<{ company_id: string }>("select distinct company_id from public.scheduled_tasks")));
    expect(seen).toEqual([{ company_id: AC }]);
  });

  it("copies only number and yes/no parameters, leaves Top Tier's jobs alone and can be run again", async () => {
    const { readFileSync } = await import("node:fs");
    await q(`update public.scheduled_tasks set enabled = true, params = '{"max_pages": 50, "questions": false, "only": "old_urls", "ids": ["x"]}'
      where company_id = '${TOP}' and task_key = 'technical_audit'`);
    await q(`delete from public.scheduled_tasks where company_id = '${AC}' and task_key = 'technical_audit'`);
    const before = await q(`select * from public.scheduled_tasks where company_id in ('${TOP}', '${RAPID}') order by company_id, task_key`);
    await db.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`select * from public.scheduled_tasks where company_id in ('${TOP}', '${RAPID}') order by company_id, task_key`)).toEqual(before);
    const [ac] = await q<{ enabled: boolean; params: unknown }>(
      `select enabled, params from public.scheduled_tasks where company_id = '${AC}' and task_key = 'technical_audit'`);
    expect(ac).toEqual({ enabled: false, params: { max_pages: 50, questions: false } });
  });

  it("lets each site switch its own jobs on without touching the others", async () => {
    const changed = await withHeader(RAPID, () => asAdmin(() =>
      q<{ company_id: string }>("update public.scheduled_tasks set enabled = true where task_key = 'gsc_sync' returning company_id")));
    expect(changed).toEqual([{ company_id: RAPID }]);
    const on = await q<{ company_id: string }>("select company_id from public.scheduled_tasks where task_key = 'gsc_sync' and enabled order by company_id");
    expect(on.map((r) => r.company_id)).not.toContain(AC);
  });

  it("scores the English/Arabic pair only on a bilingual website", async () => {
    const page = (site: string, id: string) => q(`insert into public.seo_pages (id, company_id, url, path, locale, page_type, title, last_audited_at, in_sitemap)
      values ('${id}', '${site}', 'https://example.com/${id}', '/${id}', 'en', 'static', 'A page title that is long enough', now(), true)`);
    await page(TOP, "a1000000-0000-0000-0000-000000000001");
    await page(RAPID, "a1000000-0000-0000-0000-000000000002");
    const failed = (site: string) => onSite(site, () => q<{ failed: string[] }>(
      "select failed from public.content_scores(current_date - 30, current_date) where path like '/a1%'"));
    expect((await failed(TOP))[0].failed).toContain("no_language_pair");
    expect((await failed(RAPID))[0].failed).not.toContain("no_language_pair");
  });
});


describe("publishing to the English-only websites (SQL 16)", () => {
  const change = (o: Record<string, unknown> = {}) => JSON.stringify([{ page_id: P1, path: "/services/x", url: "https://rapidplumbersdubai.com/services/x", locale: "en",
    current: { title: "Old", description: "Old" }, proposed: { title: "A new title for the page", description: "A new description for the page that is long enough." }, ...o }]);
  const insert = (site: string, kind: string, changes: string) => onSite(site, () => svc(() => q<{ id: string }>(
    `insert into public.change_requests (kind, title, changes, created_by) values ($1, 'New title', $2::jsonb, '${admin}') returning id`, [kind, changes])));

  it("is still off for the new websites until you switch it on", async () => {
    await expect(insert(RAPID, "meta", change())).rejects.toThrow(/not set up for this website/);
  });

  it("then takes one English page's title and description, and nothing else", async () => {
    await q(`update public.companies set publishing_enabled = true where id in ('${RAPID}', '${AC}')`);
    try {
      const [{ id }] = await insert(RAPID, "meta", change());
      expect(id).toBeTruthy();
      await expect(insert(AC, "internal_link", "[]")).rejects.toThrow(/Only title and description changes/);
      await expect(insert(AC, "meta", JSON.stringify([...JSON.parse(change()), ...JSON.parse(change())]))).rejects.toThrow(/one English page/);
      await expect(insert(AC, "meta", change({ locale: "ar" }))).rejects.toThrow(/one English page/);
      await expect(insert(AC, "meta", change({ proposed: { title: "A new title", description: "A new description.", h1: "New H1" } }))).rejects.toThrow(/one English page/);
      // a draft cannot be edited into something the website does not take either
      await expect(onSite(RAPID, () => svc(() => q(`update public.change_requests set changes = $1::jsonb where id = '${id}'`,
        [change({ proposed: { title: "A new title", description: "A new description.", faqs: [] } })])))).rejects.toThrow(/one English page/);
      // Top Tier (English + Arabic) is unchanged: an English + Arabic change with an H1 is accepted
      const pair = JSON.stringify([...JSON.parse(change({ proposed: { title: "T", description: "D", h1: "H" } })), ...JSON.parse(change({ locale: "ar" }))]);
      expect(await insert(TOP, "meta", pair)).toHaveLength(1);
    } finally {
      await q(`update public.companies set publishing_enabled = false where id in ('${RAPID}', '${AC}')`);
    }
  });
});

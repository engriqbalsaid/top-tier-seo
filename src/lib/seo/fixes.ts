// Which pages already have a fix, for the Optimisation pages' lists and their Refresh buttons.
//
// A page counts as "fixed" (and is left out of the lists) while one of its change requests is waiting for approval,
// approved, in a pull request or merged, and after it is verified live until the technical audit has re-checked the
// page. Once re-checked, the page's scores come from the new live page: it is listed again only if it still needs work.
import type { SupabaseClient } from "@supabase/supabase-js";

export const FIX_IN_PROGRESS = ["pending_approval", "approved", "pr_opened", "merged"] as const;
const STATUS_LABEL: Record<string, string> = {
  pending_approval: "waiting for approval", approved: "approved", pr_opened: "in a pull request", merged: "merged, going live", verified: "live, not re-checked yet",
};
/** Verified changes older than this are long re-checked by the weekly audit. */
const VERIFIED_WINDOW_DAYS = 30;

export interface Fix { crId: string; title: string; status: string; label: string }
export interface PageFixes {
  /** Page id → the fix that keeps it out of the lists. */
  hidden: Map<string, Fix>;
  /** Pages that internal-link changes add links to (until the linking pages are re-checked). */
  linkTargets: Map<string, Fix>;
  /** Pages whose change is merged or live but not re-checked: the audit should look at them first. */
  recheck: string[];
}

interface CrRow {
  id: string; title: string; kind: string; status: string; page_id: string | null; verified_at: string | null;
  changes: { page_id?: string; source_page_id?: string; target_page_id?: string }[] | null;
}

/** Page ids a change request touches: both language versions of a title change, or the pages links are added to. */
export function crPageIds(cr: Pick<CrRow, "kind" | "page_id" | "changes">): string[] {
  const ids = (cr.changes ?? []).map((c) => (cr.kind === "internal_link" ? c.source_page_id : c.page_id)).filter((x): x is string => !!x);
  return [...new Set([...(cr.kind === "meta" && cr.page_id ? [cr.page_id] : []), ...ids])];
}

/** Decides from change requests and each page's last audit which pages are fixed and which need re-checking. */
export function classifyFixes(crs: CrRow[], lastAudited: Map<string, string | null>): PageFixes {
  const hidden = new Map<string, Fix>();
  const linkTargets = new Map<string, Fix>();
  const recheck = new Set<string>();
  const set = (m: Map<string, Fix>, id: string, cr: CrRow) => {
    // an in-progress change wins over a verified one: it says better why the page is not listed
    if (!m.has(id) || cr.status !== "verified") m.set(id, { crId: cr.id, title: cr.title, status: cr.status, label: STATUS_LABEL[cr.status] ?? cr.status });
  };
  for (const cr of crs) {
    const rechecked = (id: string) => {
      const audited = lastAudited.get(id) ?? null;
      return cr.status === "verified" && !!cr.verified_at && !!audited && Date.parse(audited) > Date.parse(cr.verified_at);
    };
    for (const id of crPageIds(cr)) {
      if (rechecked(id)) continue;
      set(hidden, id, cr);
      if (cr.status === "merged" || cr.status === "verified") recheck.add(id);
    }
    if (cr.kind === "internal_link") {
      for (const c of cr.changes ?? []) if (c.target_page_id && c.source_page_id && !rechecked(c.source_page_id)) set(linkTargets, c.target_page_id, cr);
    }
  }
  return { hidden, linkTargets, recheck: [...recheck] };
}

/** Live since: page id → the newest change verified live on it in the last `days` days (Google's figures lag behind it). */
export async function recentLiveChanges(db: SupabaseClient, days = 28, now = new Date()): Promise<Map<string, { crId: string; verifiedAt: string }>> {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { data } = await db.from("change_requests").select("id, kind, page_id, verified_at, changes").in("kind", ["meta", "internal_link"])
    .eq("status", "verified").gte("verified_at", since).order("verified_at", { ascending: false }).limit(1000);
  const out = new Map<string, { crId: string; verifiedAt: string }>();
  for (const cr of (data ?? []) as (Pick<CrRow, "kind" | "page_id" | "changes"> & { id: string; verified_at: string })[]) {
    for (const id of crPageIds(cr)) if (!out.has(id)) out.set(id, { crId: cr.id, verifiedAt: cr.verified_at });
  }
  return out;
}

export async function pageFixes(db: SupabaseClient, kinds: ("meta" | "internal_link")[], now = new Date()): Promise<PageFixes> {
  const since = new Date(now.getTime() - VERIFIED_WINDOW_DAYS * 86_400_000).toISOString();
  const cols = "id, title, kind, status, page_id, verified_at, changes";
  const [open, live] = await Promise.all([
    db.from("change_requests").select(cols).in("kind", kinds).in("status", [...FIX_IN_PROGRESS]).limit(1000),
    db.from("change_requests").select(cols).in("kind", kinds).eq("status", "verified").gte("verified_at", since).limit(1000),
  ]);
  const crs = [...(open.data ?? []), ...(live.data ?? [])] as CrRow[];
  const ids = [...new Set(crs.flatMap(crPageIds))];
  const lastAudited = new Map<string, string | null>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data: pages } = await db.from("seo_pages").select("id, last_audited_at").in("id", ids.slice(i, i + 200));
    for (const p of (pages ?? []) as { id: string; last_audited_at: string | null }[]) lastAudited.set(p.id, p.last_audited_at);
  }
  return classifyFixes(crs, lastAudited);
}

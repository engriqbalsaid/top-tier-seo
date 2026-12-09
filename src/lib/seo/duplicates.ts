// Are the pages competing for a search really the same page? Used by Cannibalization: "Dismiss as intended" is only for
// pages that are genuinely different; duplicates should be merged into one page with a 301 instead.
// Every reason comes from data the dashboard already holds (redirects found by the audit, audit findings, URLs).
import { urlKey } from "@/lib/audit/findings";

export interface DupPage {
  id: string; path: string; url: string; locale: string; in_sitemap: boolean;
  /** live page this URL redirects to (old URLs, found by the technical audit) */
  redirect_target_id: string | null;
  /** paths of pages whose text is mostly the same (open near_duplicate finding) */
  near_duplicate_of: string[];
  /** the URL Google chose as canonical when it is not this page (open google_canonical_other finding) */
  google_canonical: string | null;
}

export type DupReason = "same_destination" | "near_duplicate" | "google_canonical" | "same_url_words";

export const DUP_REASONS: Record<DupReason, string> = {
  same_destination: "one URL already redirects to the other (or both end on the same page)",
  near_duplicate: "most of their text is the same",
  google_canonical: "Google treats one as a duplicate of the other",
  same_url_words: "their URLs name the same service and area",
};

export interface DupPair { a: string; b: string; reasons: DupReason[] }

// words that only say where a page sits in the site, not what it is about
const FILLER = new Set(["services", "service", "areas", "area", "dubai", "uae", "in", "and", "the", "near", "me", "ar",
  "خدمات", "خدمة", "المناطق", "في", "دبي"]);

const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** The words of a URL path that say what the page is about, sorted: /areas/ac-cleaning-services-jumeirah → ac, cleaning, jumeirah. */
export function urlWords(path: string): string[] {
  return [...new Set(decode(path).toLowerCase().split(/[/\-_\s]+/).filter((w) => w && !FILLER.has(w)))].sort();
}

const isHome = (path: string) => /^\/(ar\/?)?$/.test(decode(path));

/** Every pair of the given pages (same language) that are duplicates of each other, with the evidence. */
export function duplicatePairs(pages: DupPage[]): DupPair[] {
  const out: DupPair[] = [];
  const dest = (p: DupPage) => p.redirect_target_id ?? p.id;
  for (let i = 0; i < pages.length; i++) {
    for (let j = i + 1; j < pages.length; j++) {
      const a = pages[i], b = pages[j];
      if (a.locale !== b.locale || a.id === b.id) continue;
      const reasons: DupReason[] = [];
      if (dest(a) === dest(b)) reasons.push("same_destination");
      if (a.near_duplicate_of.includes(b.path) || b.near_duplicate_of.includes(a.path)) reasons.push("near_duplicate");
      if ((a.google_canonical && urlKey(a.google_canonical) === urlKey(b.url)) || (b.google_canonical && urlKey(b.google_canonical) === urlKey(a.url))) reasons.push("google_canonical");
      const wa = urlWords(a.path), wb = urlWords(b.path);
      if (!isHome(a.path) && !isHome(b.path) && wa.length > 0 && wa.join(" ") === wb.join(" ")) reasons.push("same_url_words");
      if (reasons.length) out.push({ a: a.id, b: b.id, reasons });
    }
  }
  return out;
}

export type MergeAction =
  /** an old URL that already redirects to the page to keep: nothing to merge; make sure it is one hop (Technical audit) */
  | "already_redirects"
  /** an old URL that does not redirect to the page to keep: give it a one-hop 301 (Technical audit) */
  | "redirect_old_url"
  /** a live page: move any unique content into the page to keep, remove it from the website and 301 it */
  | "merge_live";

export interface MergeStep { page_id: string; path: string; action: MergeAction; reasons: DupReason[] }
export interface MergePlan { keep: { page_id: string; path: string }; steps: MergeStep[] }

/**
 * For each group of duplicates: which page to keep and what to do with the others. The page to keep is a live
 * (sitemap) page — preferably the one the old URLs already redirect to — with the most impressions for the search.
 */
export function mergePlans(pages: DupPage[], pairs: DupPair[], impressions: ReadonlyMap<string, number>): MergePlan[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const parent = new Map<string, string>();
  const find = (x: string): string => { const p = parent.get(x) ?? x; if (p === x) return x; const r = find(p); parent.set(x, r); return r; };
  for (const { a, b } of pairs) parent.set(find(a), find(b));
  const groups = new Map<string, string[]>();
  for (const id of new Set(pairs.flatMap((p) => [p.a, p.b]))) groups.set(find(id), [...(groups.get(find(id)) ?? []), id]);

  const plans: MergePlan[] = [];
  for (const ids of groups.values()) {
    const members = ids.map((id) => byId.get(id)!).filter(Boolean);
    const targets = new Set(members.map((m) => m.redirect_target_id).filter(Boolean));
    const rank = (p: DupPage) => [Number(p.in_sitemap), Number(targets.has(p.id)), impressions.get(p.id) ?? 0];
    const keep = [...members].sort((x, y) => {
      const rx = rank(x), ry = rank(y);
      return ry[0] - rx[0] || ry[1] - rx[1] || ry[2] - rx[2] || x.path.localeCompare(y.path);
    })[0];
    const steps: MergeStep[] = members.filter((m) => m.id !== keep.id).map((m) => {
      const reasons = [...new Set(pairs.filter((p) => (p.a === m.id || p.b === m.id)).flatMap((p) => p.reasons))];
      const action: MergeAction = m.in_sitemap ? "merge_live" : m.redirect_target_id === keep.id ? "already_redirects" : "redirect_old_url";
      return { page_id: m.id, path: m.path, action, reasons };
    }).sort((x, y) => (impressions.get(y.page_id) ?? 0) - (impressions.get(x.page_id) ?? 0));
    plans.push({ keep: { page_id: keep.id, path: keep.path }, steps });
  }
  return plans;
}

/** Plain-language next step for one page of a merge plan. */
export function mergeAdvice(step: MergeStep, keepPath: string): string {
  switch (step.action) {
    case "already_redirects": return `Already redirects to ${keepPath}; Google still shows the old URL. Make sure it is a single 301 (Technical audit → Duplicate URL clusters) and Google will drop it.`;
    case "redirect_old_url": return `Old URL: give it a one-hop 301 to ${keepPath} (Technical audit → Duplicate URL clusters).`;
    case "merge_live": return `Move anything unique on this page into ${keepPath}, then remove it from the website and 301 it to ${keepPath} (English and Arabic together).`;
  }
}

interface PageRow { id: string; path: string; url: string; locale: string; in_sitemap: boolean; redirect_target_id: string | null }
interface IssueRow { page_id: string; issue_code: string; details: { similar_to?: string; google_canonical?: string } | null }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (t: string) => any };

/** Loads what duplicatePairs needs for these pages (RLS applies: works with the session client). */
export async function loadDupPages(db: Db, pageIds: string[]): Promise<DupPage[]> {
  const ids = [...new Set(pageIds)];
  if (!ids.length) return [];
  const out: DupPage[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const [{ data: pages, error }, { data: issues, error: e2 }] = await Promise.all([
      db.from("seo_pages").select("id, path, url, locale, in_sitemap, redirect_target_id").in("id", part),
      db.from("audit_issues").select("page_id, issue_code, details").in("page_id", part).is("resolved_at", null)
        .in("issue_code", ["near_duplicate", "google_canonical_other"]),
    ]);
    if (error || e2) throw new Error((error ?? e2).message);
    const byPage = new Map<string, IssueRow[]>();
    for (const r of (issues ?? []) as IssueRow[]) byPage.set(r.page_id, [...(byPage.get(r.page_id) ?? []), r]);
    for (const p of (pages ?? []) as PageRow[]) {
      const own = byPage.get(p.id) ?? [];
      out.push({ ...p, near_duplicate_of: own.filter((r) => r.issue_code === "near_duplicate" && r.details?.similar_to).map((r) => r.details!.similar_to!),
        google_canonical: own.find((r) => r.issue_code === "google_canonical_other" && r.details?.google_canonical)?.details?.google_canonical ?? null });
    }
  }
  return out;
}

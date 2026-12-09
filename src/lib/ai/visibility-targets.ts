// Which page should answer each tracked AI question, and whether the AI answers cite it.
// Runner-safe (used by the ai_visibility and auto_optimize jobs and the AI search page).
import type { SupabaseClient } from "@supabase/supabase-js";
import { textMatch, type PageLite } from "@/lib/seo/target-pages";

export type CitationStatus = "page_cited" | "other_page" | "lost" | "not_cited" | "unknown";
/** Statuses where the target page needs work to be cited. */
export const NEEDS_WORK: ReadonlySet<CitationStatus> = new Set(["lost", "not_cited", "other_page"]);
export const STATUS_LABEL: Record<CitationStatus, string> = {
  page_cited: "page cited", other_page: "another page cited", lost: "citation lost", not_cited: "not cited", unknown: "not asked yet",
};

/** Comparable form of a URL: host without www, decoded path without trailing slash, no query or fragment. */
export function normUrl(u: string): string | null {
  try {
    const x = new URL(u);
    let path = x.pathname;
    try { path = decodeURI(path); } catch { /* keep encoded */ }
    if (path.length > 1) path = path.replace(/\/+$/, "");
    return `${x.hostname.toLowerCase().replace(/^www\./, "")}${path}`;
  } catch {
    return null;
  }
}

export interface CheckLite { site_cited: boolean; cited_urls: string[]; error: string | null }

/** Status from the checks of one question, newest first. Failed checks are ignored. */
export function citationStatus(targetUrl: string | null, checks: CheckLite[]): CitationStatus {
  const ok = checks.filter((c) => !c.error);
  if (!ok.length) return "unknown";
  const target = targetUrl ? normUrl(targetUrl) : null;
  const citesTarget = (c: CheckLite) => !!target && c.cited_urls.some((u) => normUrl(u) === target);
  const [latest, ...older] = ok;
  if (!target) return latest.site_cited ? "other_page" : "not_cited";
  if (citesTarget(latest)) return "page_cited";
  if (older.some(citesTarget)) return "lost";
  return latest.site_cited ? "other_page" : "not_cited";
}

export interface PromptStatus {
  prompt_id: string; prompt: string; locale: string; target_page_id: string | null; target_path: string | null;
  alternate_page_id: string | null; status: CitationStatus;
}

/** Every active question with its target page and citation status (from its last 4 answers). */
export async function promptStatuses(db: SupabaseClient): Promise<PromptStatus[]> {
  const { data: prompts, error } = await db.from("ai_visibility_prompts").select("id, prompt, locale, target_page_id").eq("active", true);
  if (error) throw new Error(`Could not read AI questions: ${error.message}`);
  const list = (prompts ?? []) as { id: string; prompt: string; locale: string; target_page_id: string | null }[];
  if (!list.length) return [];
  const targetIds = [...new Set(list.map((p) => p.target_page_id).filter((x): x is string => !!x))];
  const [{ data: pages }, { data: checks }] = await Promise.all([
    targetIds.length ? db.from("seo_pages").select("id, url, path, alternate_page_id").in("id", targetIds) : Promise.resolve({ data: [] }),
    db.from("ai_visibility_checks").select("prompt_id, site_cited, cited_urls, error, checked_at").in("prompt_id", list.map((p) => p.id))
      .order("checked_at", { ascending: false }).limit(list.length * 8),
  ]);
  const pageById = new Map(((pages ?? []) as { id: string; url: string; path: string; alternate_page_id: string | null }[]).map((p) => [p.id, p]));
  const byPrompt = new Map<string, CheckLite[]>();
  for (const c of (checks ?? []) as (CheckLite & { prompt_id: string })[]) {
    const a = byPrompt.get(c.prompt_id) ?? [];
    if (a.length < 4) a.push(c);
    byPrompt.set(c.prompt_id, a);
  }
  return list.map((p) => {
    const page = p.target_page_id ? pageById.get(p.target_page_id) : undefined;
    return { prompt_id: p.id, prompt: p.prompt, locale: p.locale, target_page_id: page?.id ?? null, target_path: page?.path ?? null,
      alternate_page_id: page?.alternate_page_id ?? null, status: citationStatus(page?.url ?? null, byPrompt.get(p.id) ?? []) };
  });
}

/** Pages (and their other-language versions) that should be cited for questions but are not, with those questions. */
export function priorityPages(statuses: PromptStatus[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const s of statuses) {
    if (!s.target_page_id || !NEEDS_WORK.has(s.status)) continue;
    for (const id of [s.target_page_id, s.alternate_page_id]) if (id) out.set(id, [...(out.get(id) ?? []), s.prompt]);
  }
  return out;
}

/** Gives questions without a target page (and not set by a person) the page that clearly matches their words. */
export async function assignPromptTargets(db: SupabaseClient): Promise<{ checked: number; assigned: number }> {
  const { data: prompts } = await db.from("ai_visibility_prompts").select("id, prompt, locale, target_path").is("target_page_id", null).is("target_method", null);
  const list = (prompts ?? []) as { id: string; prompt: string; locale: string; target_path?: string | null }[];
  if (!list.length) return { checked: 0, assigned: 0 };
  const { data: pages } = await db.from("seo_pages").select("id, path, locale, page_type, title, h1").is("removed_at", null).eq("in_sitemap", true).limit(5000);
  const all = (pages ?? []) as PageLite[];
  let assigned = 0;
  for (const p of list) {
    // a starter question's planned page wins, once the sitemap import has added it; until then nothing is guessed
    if (p.target_path) {
      const page = all.find((x) => x.path === p.target_path && x.locale === p.locale);
      if (!page) continue;
      const { error } = await db.from("ai_visibility_prompts").update({ target_page_id: page.id, target_method: "manual" }).eq("id", p.id);
      if (!error) assigned++;
      continue;
    }
    const m = textMatch(p.prompt, p.locale, all);
    if (!m) continue;
    const { error } = await db.from("ai_visibility_prompts").update({ target_page_id: m.page_id, target_method: "auto" }).eq("id", p.id);
    if (!error) assigned++;
  }
  return { checked: list.length, assigned };
}

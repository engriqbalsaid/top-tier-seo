// Drafting a cannibalization fix: used by "Fix this" on the Cannibalization page (a person picks the main page) and by
// the nightly automation (it picks the main page itself). No server-only imports, so the runner can use it.
// Every change is a change request: nothing here writes to the website.
import type Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BudgetExceededError } from "@/lib/ai/claude";
import { writeDraft, type DraftInput } from "@/lib/ai/drafts";
import { buildLinkChanges, buildMetaChanges } from "@/lib/changes/build";
import { linkProblems } from "@/lib/changes/links";
import { metaProblems } from "@/lib/changes/meta";
import { periodRange } from "@/lib/periods";
import { MAX_REFOCUS, findAnchor, hasQueryWords } from "./cannibalization";
import { FIX_IN_PROGRESS } from "./fixes";

/** A query's fix that went live counts as settled once Search Console has this many days of data after it. */
export const GSC_SETTLE_DAYS = 28;

export interface FixPage {
  id: string; url: string; path: string; locale: string; page_type: string; title: string | null; meta_description: string | null;
  h1: string | null; word_count: number | null; alternate_page_id: string | null;
}
export const FIX_PAGE_COLS = "id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id";

export interface CandidatePage { page_id: string; path: string; impressions: number; clicks: number; position: number; share: number }
export interface Candidate {
  query_id: string; query: string; locale: string; impressions: number; clicks: number; page_count: number; top_share: number;
  severity: number; dismissed: boolean; dismissal_note: string | null; pages: CandidatePage[];
}

/**
 * True while a query's latest fix is on its way (every change request in progress), or went live too recently for
 * Search Console to show the effect.
 */
export function fixOnItsWay(crIds: string[] | undefined, crs: ReadonlyMap<string, { status: string; verified_at: string | null }>, settleFrom: number): boolean {
  return !!crIds?.length && crIds.every((id) => {
    const c = crs.get(id);
    return !!c && ((FIX_IN_PROGRESS as readonly string[]).includes(c.status) || (c.status === "verified" && !!c.verified_at && Date.parse(c.verified_at) > settleFrom));
  });
}

/**
 * The page that should rank, when nobody chose it: the keyword library's target page when it competes, otherwise the
 * page Google already prefers (most clicks, then the biggest share of impressions, then the best position).
 */
export function choosePrimary(pages: CandidatePage[], targetPageId?: string | null): { page: CandidatePage; why: string } | null {
  const target = targetPageId ? pages.find((p) => p.page_id === targetPageId) : undefined;
  if (target) return { page: target, why: "it is this search's target page in Keywords" };
  const best = [...pages].sort((a, b) => Number(b.clicks) - Number(a.clicks) || Number(b.share) - Number(a.share) || Number(a.position) - Number(b.position))[0];
  if (!best) return null;
  return { page: best, why: Number(best.clicks) > 0 ? "it gets the most clicks for this search" : "Google shows it most for this search" };
}

/**
 * Searches the automation fixes tonight: open (not dismissed), no fix on its way or in the last month (`skip`), no page
 * waiting for a URL consolidation (`blockedPages`) and no duplicate pages (those need a 301 and a merge, done by hand),
 * most severe first.
 */
export function pickCannibalization(list: Candidate[], skip: ReadonlySet<string>, blockedPages: ReadonlySet<string>, duplicateQueries: ReadonlySet<string>, n: number): Candidate[] {
  return list
    .filter((c) => !c.dismissed && !skip.has(c.query_id) && !duplicateQueries.has(c.query_id) && c.pages.length >= 2
      && !c.pages.some((p) => blockedPages.has(p.page_id)))
    .sort((a, b) => Number(b.severity) - Number(a.severity) || Number(b.impressions) - Number(a.impressions))
    .slice(0, n);
}

export interface FixInput {
  query: { id: string; query: string; locale: string };
  primary: FixPage;
  competing: FixPage[];
  links: boolean;
  refocus: boolean;
  /** Claude, when refocusing; null with `clientProblem` saying why it is unavailable. */
  client: Anthropic | null;
  clientProblem?: string;
  /** Pages whose title must not change now (changed recently, or a change in progress). */
  noRefocus?: ReadonlySet<string>;
  /** At most this many pages are rewritten (default MAX_REFOCUS). */
  maxRefocus?: number;
  /** A note recorded first (e.g. why the automation chose the main page). */
  firstNote?: string;
  /** Who files the change requests: a person (profile id) or the automation (its id; profileId null). */
  author: { changeRequestsBy: string; profileId: string | null; titleStart: string; linkSource: "manual" | "ai" };
}

export interface FixResult { crIds: string[]; linkCrId: string | null; metaCrIds: string[]; refocused: string[]; notes: string[]; costUsd: number; budgetExceeded: boolean }

/**
 * Drafts a fix for one cannibalized query:
 * 1. the main page becomes the query's target page (keyword library);
 * 2. competing pages get a link to it, with the query's own words as the anchor (one internal-link change request);
 * 3. Claude rewrites the competing pages' titles, descriptions and H1 so they stop targeting the query, when their
 *    title or H1 uses it (one change request per page, English and Arabic together).
 * The fix is recorded in cannibalization_fixes. `admin` records AI usage (the service-role client).
 */
export async function draftCannibalizationFix(db: SupabaseClient, admin: SupabaseClient, o: FixInput): Promise<FixResult> {
  const { query: q, primary, competing, author } = o;
  const notes: string[] = o.firstNote ? [o.firstNote] : [];
  const res: FixResult = { crIds: [], linkCrId: null, metaCrIds: [], refocused: [], notes, costUsd: 0, budgetExceeded: false };

  // 1. the main page becomes the query's target page
  const normalized = q.query.toLowerCase();
  const { data: kw } = await db.from("seo_keywords").select("id").eq("normalized", normalized).eq("locale", q.locale).maybeSingle();
  const kwRes = kw
    ? await db.from("seo_keywords").update({ target_page_id: primary.id }).eq("id", kw.id)
    : await db.from("seo_keywords").insert({ keyword: q.query, normalized, locale: q.locale, tracked: true, source: "gsc", target_page_id: primary.id, created_by: author.profileId });
  notes.push(kwRes.error ? `Target page not saved: ${kwRes.error.message}` : `Target page for "${q.query}" set to ${primary.path}.`);

  // 2. links from the competing pages to the main page
  if (o.links) {
    const ids = competing.map((p) => p.id);
    const [{ data: existing }, { data: texts }, { data: pending }] = await Promise.all([
      db.from("page_links").select("source_page_id").in("source_page_id", ids).eq("target_page_id", primary.id),
      db.from("page_content").select("page_id, text").in("page_id", ids),
      db.from("internal_link_suggestions").select("source_page_id").in("source_page_id", ids).eq("target_page_id", primary.id).in("status", ["planned", "done"]),
    ]);
    const linked = new Set(((existing ?? []) as { source_page_id: string }[]).map((l) => l.source_page_id));
    const inProgress = new Set(((pending ?? []) as { source_page_id: string }[]).map((l) => l.source_page_id));
    const text = new Map(((texts ?? []) as { page_id: string; text: string }[]).map((t) => [t.page_id, t.text]));
    const suggestionIds: string[] = [];
    for (const p of competing) {
      if (linked.has(p.id)) { notes.push(`${p.path} already links to ${primary.path}.`); continue; }
      if (inProgress.has(p.id)) { notes.push(`A link from ${p.path} to ${primary.path} is already drafted or added.`); continue; }
      const found = findAnchor(text.get(p.id) ?? "", q.query, primary);
      if (!found) { notes.push(`${p.path} never uses words of "${q.query}" that fit ${primary.path}, so no link was guessed.`); continue; }
      const { data: s, error } = await db.from("internal_link_suggestions").upsert({
        source_page_id: p.id, target_page_id: primary.id, anchor_text: found.anchor, context: found.context,
        reason: `Cannibalization fix for "${q.query}": point the competing page at the main page.`, score: 100, status: "new", updated_by: author.profileId,
      }, { onConflict: "source_page_id,target_page_id,anchor_text" }).select("id").single();
      if (error || !s) { notes.push(`${p.path}: link suggestion not saved (${error?.message ?? "no row"}).`); continue; }
      suggestionIds.push(s.id);
    }
    if (suggestionIds.length) {
      const built = await buildLinkChanges(db, suggestionIds);
      const problems = "error" in built ? [built.error] : linkProblems(built.changes);
      if ("error" in built || problems.length) notes.push(`Links not drafted: ${problems.join(" ")}`);
      else {
        const { data: cr, error } = await db.from("change_requests").insert({
          kind: "internal_link", title: `${author.titleStart}: link ${built.changes.length} page(s) to ${primary.path}`,
          reason: `Several pages compete for "${q.query}". Linking them to ${primary.path} with the query's words as the anchor tells Google which page to rank.`,
          page_id: null, changes: built.changes, source: author.linkSource, created_by: author.changeRequestsBy,
        }).select("id").single();
        if (error || !cr) notes.push(`Links not drafted: ${error?.message ?? "no row"}`);
        else {
          res.crIds.push(cr.id); res.linkCrId = cr.id;
          await db.from("internal_link_suggestions").update({ status: "planned" }).in("id", suggestionIds);
          notes.push(`Drafted ${built.changes.length} link(s) to ${primary.path}.`);
        }
      }
    }
  }

  // 3. AI-refocused titles for the competing pages that use the query in their title or H1
  if (o.refocus) {
    const targets = competing.filter((p) => hasQueryWords(`${p.title ?? ""} ${p.h1 ?? ""}`, q.query));
    for (const p of competing) if (!targets.includes(p)) notes.push(`${p.path} does not target "${q.query}" in its title or H1: no rewrite needed.`);
    const blocked = targets.filter((p) => o.noRefocus?.has(p.id) || (p.alternate_page_id && o.noRefocus?.has(p.alternate_page_id)));
    for (const p of blocked) notes.push(`${p.path}: its title changed recently or has a change in progress, so it was not rewritten now.`);
    const todo = targets.filter((p) => !blocked.includes(p));
    const max = Math.max(0, o.maxRefocus ?? MAX_REFOCUS);
    if (todo.length && !o.client) notes.push(`Titles not rewritten: ${o.clientProblem ?? "AI unavailable."}`);
    if (todo.length && o.client) {
      const { data: range } = await db.rpc("google_data_range");
      const last = (range as { gsc_last: string | null } | null)?.gsc_last;
      const r = last ? periodRange("3m", last) : { from: "2000-01-01", to: "2000-01-01" };
      for (const p of todo.slice(0, max)) {
        if (!p.alternate_page_id) { notes.push(`${p.path} has no linked ${p.locale === "en" ? "Arabic" : "English"} version: English and Arabic must change together.`); continue; }
        const [{ data: content }, { data: queries }, { data: alt }] = await Promise.all([
          db.from("page_content").select("text, headings").eq("page_id", p.id).maybeSingle(),
          db.rpc("content_page_queries", { p_page_id: p.id, p_from: r.from, p_to: r.to }),
          db.from("seo_pages").select("path").eq("id", p.alternate_page_id).maybeSingle(),
        ]);
        if (!content?.text) { notes.push(`${p.path}: run the technical audit first so its text is available.`); continue; }
        const input: DraftInput = { page: p, alternatePath: alt?.path ?? null, headings: (content.headings ?? []) as DraftInput["headings"], text: content.text,
          queries: (queries ?? []) as DraftInput["queries"], failedChecks: [], refocus: { query: q.query, primaryPath: primary.path } };
        try {
          const { draft, cost, model } = await writeDraft(o.client, db, admin, input);
          res.costUsd += cost;
          const { data: saved } = await admin.from("content_drafts").insert({ page_id: p.id, focus_query: draft.focus_query, rationale: draft.rationale,
            en: draft.en, ar: draft.ar, model, cost_usd: cost, created_by: author.profileId }).select("id").maybeSingle();
          const own = p.locale === "ar" ? draft.ar : draft.en;
          const withH1 = hasQueryWords(p.h1, q.query);
          if (hasQueryWords(`${own.title} ${withH1 ? own.h1 : ""}`, q.query)) {
            notes.push(`${p.path}: the AI's new title still targets "${q.query}", so no change was drafted. The draft is saved under Content optimisation.`);
            continue;
          }
          const built = await buildMetaChanges(db, p.id, {
            en: { title: draft.en.title, description: draft.en.meta_description, ...(withH1 ? { h1: draft.en.h1 } : {}) },
            ar: { title: draft.ar.title, description: draft.ar.meta_description, ...(withH1 ? { h1: draft.ar.h1 } : {}) } });
          if ("error" in built) { notes.push(`${p.path}: ${built.error}`); continue; }
          const problems = metaProblems(built.changes);
          if (problems.length) { notes.push(`${p.path}: the AI draft needs editing (${problems.join(" ")}). It is saved under Content optimisation.`); continue; }
          const { data: cr, error } = await db.from("change_requests").insert({
            kind: "meta", title: `${author.titleStart}: refocus ${built.enPath} away from "${q.query}"`, source: "ai", created_by: author.changeRequestsBy,
            reason: `${draft.rationale}\n\n${built.enPath} competed with ${primary.path} for "${q.query}". New focus: ${draft.focus_query}.`.slice(0, 4000),
            page_id: built.mainPageId, changes: built.changes, content_draft_id: saved?.id ?? null,
          }).select("id").single();
          if (error || !cr) { notes.push(error?.code === "23505" ? `${p.path} already has a title change in progress.` : `${p.path}: ${error?.message ?? "not saved"}`); continue; }
          res.crIds.push(cr.id); res.metaCrIds.push(cr.id);
          res.refocused.push(p.id, p.alternate_page_id);
          notes.push(`Drafted a new title and description${withH1 ? " and H1" : ""} for ${built.enPath} (new focus: ${draft.focus_query}).`);
        } catch (e) {
          if (e instanceof BudgetExceededError) { notes.push(e.message); res.budgetExceeded = true; break; }
          notes.push(`${p.path}: the AI draft failed (${(e as Error).message}).`);
        }
      }
      if (todo.length > max) notes.push(`Only ${max} page(s) are rewritten per fix; the rest can be fixed again later.`);
    }
  }

  const { error: fixErr } = await db.from("cannibalization_fixes").insert({ query_id: q.id, primary_page_id: primary.id, change_request_ids: res.crIds, notes, created_by: author.profileId });
  if (fixErr) notes.push(`The fix record was not saved: ${fixErr.message}`);
  return res;
}

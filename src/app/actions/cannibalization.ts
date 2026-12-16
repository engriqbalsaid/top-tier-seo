"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { writeDraft, type DraftInput } from "@/lib/ai/drafts";
import { requireRole } from "@/lib/auth";
import { buildLinkChanges, buildMetaChanges } from "@/lib/changes/build";
import { linkProblems } from "@/lib/changes/links";
import { metaProblems } from "@/lib/changes/meta";
import { periodRange } from "@/lib/periods";
import { MAX_REFOCUS, findAnchor, hasQueryWords } from "@/lib/seo/cannibalization";
import { currentSiteId, publishingBlocked } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ActionState } from "./types";

const fixSchema = z.object({
  query_id: z.uuid(),
  primary_page_id: z.uuid(),
  others: z.array(z.uuid()).min(1).max(10),
  links: z.boolean(),
  refocus: z.boolean(),
});

interface Page { id: string; url: string; path: string; locale: string; page_type: string; title: string | null; meta_description: string | null; h1: string | null; word_count: number | null; alternate_page_id: string | null }

/**
 * Drafts a fix for one cannibalized query. Nothing reaches the website without the approval workflow:
 * 1. the chosen page becomes the query's target page (keyword library);
 * 2. competing pages get a link to it, with the query's own words as the anchor (one internal-link change request);
 * 3. optionally, Claude rewrites the competing pages' titles, descriptions and H1 so they stop targeting the query
 *    (one title/description change request per page, English and Arabic together).
 */
export async function fixCannibalization(_: ActionState, formData: FormData): Promise<ActionState> {
  const ctx = await requireRole("editor");
  if (ctx.error) return { ok: false, message: ctx.error };
  const blocked = await publishingBlocked("cannibalization");
  if (blocked) return { ok: false, message: blocked };
  const parsed = fixSchema.safeParse({
    query_id: formData.get("query_id"), primary_page_id: formData.get("primary_page_id"),
    others: [...new Set(formData.getAll("others").map(String))].filter((id) => id !== formData.get("primary_page_id")),
    links: formData.get("links") === "on", refocus: formData.get("refocus") === "on",
  });
  if (!parsed.success) return { ok: false, message: "Pick the page that should rank." };
  const { query_id, primary_page_id, others, links, refocus } = parsed.data;
  if (!links && !refocus) return { ok: false, message: "Tick at least one fix." };
  const db = ctx.supabase;

  const { data: q } = await db.from("gsc_queries").select("id, query, locale").eq("id", query_id).maybeSingle();
  if (!q) return { ok: false, message: "Query not found." };
  const cols = "id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id";
  const { data: pageRows } = await db.from("seo_pages").select(cols).in("id", [primary_page_id, ...others]).is("removed_at", null);
  const pages = new Map(((pageRows ?? []) as Page[]).map((p) => [p.id, p]));
  const primary = pages.get(primary_page_id);
  if (!primary) return { ok: false, message: "The chosen page was not found." };
  const competing = others.map((id) => pages.get(id)).filter((p): p is Page => !!p && p.locale === primary.locale);
  if (!competing.length) return { ok: false, message: "No competing pages to fix." };

  const notes: string[] = [];
  const crIds: string[] = [];

  // 1. the chosen page becomes the query's target page
  const normalized = q.query.toLowerCase();
  const { data: kw } = await db.from("seo_keywords").select("id").eq("normalized", normalized).eq("locale", q.locale).maybeSingle();
  const kwRes = kw
    ? await db.from("seo_keywords").update({ target_page_id: primary.id }).eq("id", kw.id)
    : await db.from("seo_keywords").insert({ keyword: q.query, normalized, locale: q.locale, tracked: true, source: "gsc", target_page_id: primary.id, created_by: ctx.user.id });
  notes.push(kwRes.error ? `Target page not saved: ${kwRes.error.message}` : `Target page for "${q.query}" set to ${primary.path}.`);

  // 2. links from the competing pages to the chosen page
  if (links) {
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
      const found = findAnchor(text.get(p.id) ?? "", q.query);
      if (!found) { notes.push(`${p.path} never uses the words "${q.query}", so no link was guessed: add one by hand or refocus it.`); continue; }
      const { data: s, error } = await db.from("internal_link_suggestions").upsert({
        source_page_id: p.id, target_page_id: primary.id, anchor_text: found.anchor, context: found.context,
        reason: `Cannibalization fix for "${q.query}": point the competing page at the main page.`, score: 100, status: "new", updated_by: ctx.user.id,
      }, { onConflict: "source_page_id,target_page_id,anchor_text" }).select("id").single();
      if (error) { notes.push(`${p.path}: link suggestion not saved (${error.message}).`); continue; }
      suggestionIds.push(s.id);
    }
    if (suggestionIds.length) {
      const built = await buildLinkChanges(db, suggestionIds);
      const problems = "error" in built ? [built.error] : linkProblems(built.changes);
      if (problems.length || "error" in built) notes.push(`Links not drafted: ${problems.join(" ")}`);
      else {
        const { data: cr, error } = await db.from("change_requests").insert({
          kind: "internal_link", title: `Cannibalization: link ${built.changes.length} page(s) to ${primary.path}`,
          reason: `Several pages compete for "${q.query}". Linking them to ${primary.path} with the query's words as the anchor tells Google which page to rank.`,
          page_id: null, changes: built.changes, source: "manual", created_by: ctx.user.id,
        }).select("id").single();
        if (error) notes.push(`Links not drafted: ${error.message}`);
        else {
          crIds.push(cr.id);
          await db.from("internal_link_suggestions").update({ status: "planned" }).in("id", suggestionIds);
          notes.push(`Drafted ${built.changes.length} link(s) to ${primary.path}.`);
        }
      }
    }
  }

  // 3. AI-refocused titles for the competing pages that use the query in their title or H1
  if (refocus) {
    const targets = competing.filter((p) => hasQueryWords(`${p.title ?? ""} ${p.h1 ?? ""}`, q.query));
    for (const p of competing) if (!targets.includes(p)) notes.push(`${p.path} does not target "${q.query}" in its title or H1: no rewrite needed.`);
    if (targets.length) {
      let client: ReturnType<typeof claudeClient> | null = null;
      try { client = claudeClient(); } catch (e) {
        notes.push(e instanceof AiConfigError ? "Titles not rewritten: ANTHROPIC_API_KEY is missing." : "Titles not rewritten: AI unavailable.");
      }
      const { data: range } = await db.rpc("google_data_range");
      const last = (range as { gsc_last: string | null } | null)?.gsc_last;
      const r = last ? periodRange("3m", last) : { from: "2000-01-01", to: "2000-01-01" };
      const admin = createAdminClient(await currentSiteId());
      for (const p of client ? targets.slice(0, MAX_REFOCUS) : []) {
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
          const { draft, cost, model } = await writeDraft(client!, db, admin, input);
          const { data: saved } = await admin.from("content_drafts").insert({ page_id: p.id, focus_query: draft.focus_query, rationale: draft.rationale,
            en: draft.en, ar: draft.ar, model, cost_usd: cost, created_by: ctx.user.id }).select("id").single();
          const own = p.locale === "ar" ? draft.ar : draft.en;
          if (hasQueryWords(`${own.title} ${hasQueryWords(p.h1, q.query) ? own.h1 : ""}`, q.query)) {
            notes.push(`${p.path}: the AI's new title still targets "${q.query}", so no change was drafted. The draft is saved under Content optimisation to edit by hand.`);
            continue;
          }
          const withH1 = hasQueryWords(p.h1, q.query);
          const built = await buildMetaChanges(db, p.id, {
            en: { title: draft.en.title, description: draft.en.meta_description, ...(withH1 ? { h1: draft.en.h1 } : {}) },
            ar: { title: draft.ar.title, description: draft.ar.meta_description, ...(withH1 ? { h1: draft.ar.h1 } : {}) } });
          if ("error" in built) { notes.push(`${p.path}: ${built.error}`); continue; }
          const problems = metaProblems(built.changes);
          if (problems.length) { notes.push(`${p.path}: the AI draft needs editing (${problems.join(" ")}). It is saved under Content optimisation.`); continue; }
          const { data: cr, error } = await db.from("change_requests").insert({
            kind: "meta", title: `Cannibalization: refocus ${built.enPath} away from "${q.query}"`, source: "ai", created_by: ctx.user.id,
            reason: `${draft.rationale}\n\n${built.enPath} competed with ${primary.path} for "${q.query}". New focus: ${draft.focus_query}.`.slice(0, 4000),
            page_id: built.mainPageId, changes: built.changes, content_draft_id: saved?.id ?? null,
          }).select("id").single();
          if (error) { notes.push(error.code === "23505" ? `${p.path} already has a title change in progress.` : `${p.path}: ${error.message}`); continue; }
          crIds.push(cr.id);
          notes.push(`Drafted a new title and description${withH1 ? " and H1" : ""} for ${built.enPath} (new focus: ${draft.focus_query}).`);
        } catch (e) {
          if (e instanceof BudgetExceededError) { notes.push(e.message); break; }
          notes.push(`${p.path}: the AI draft failed (${(e as Error).message}).`);
        }
      }
      if (targets.length > MAX_REFOCUS) notes.push(`Only ${MAX_REFOCUS} pages are rewritten per fix; run it again for the rest.`);
    }
  }

  const { error: fixErr } = await db.from("cannibalization_fixes").insert({ query_id, primary_page_id: primary.id, change_request_ids: crIds, notes, created_by: ctx.user.id });
  if (fixErr) notes.push(`The fix record was not saved: ${fixErr.message}`);
  await db.rpc("log_activity", { p_module: "cannibalization", p_action: "cannibalization.fix_drafted", p_entity_type: "gsc_query", p_entity_id: query_id,
    p_details: { query: q.query, primary: primary.path, change_requests: crIds } });
  revalidatePath("/cannibalization");
  revalidatePath("/approvals");
  return {
    ok: crIds.length > 0,
    message: crIds.length
      ? `${crIds.length} change request(s) drafted. Review and submit them in the Approval center. ${notes.join(" ")}`
      : `No change request was drafted. ${notes.join(" ")}`,
  };
}

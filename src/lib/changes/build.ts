// Builds a page change (title, description, optional H1 and body copy) for a page and its other-language version from the page inventory.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LinkChange } from "./links";
import { keepEmptyFields } from "./fill";
import { cleanBody, type MetaChange, type MetaText } from "./meta";
import { TOP_TIER_PROFILE, type PublishProfile } from "./profiles";

interface PageRow { id: string; url: string; path: string; locale: string; page_type: string; title: string | null; meta_description: string | null; h1: string | null; alternate_page_id: string | null }

/**
 * A title or description left empty keeps what that page shows now, and an empty H1 is left out (that page keeps its
 * H1), so a change can be written for one language; `kept` lists those fields.
 */
export async function buildMetaChanges(db: SupabaseClient, pageId: string, written: { en: MetaText; ar: MetaText },
  profile: PublishProfile = TOP_TIER_PROFILE):
  Promise<{ changes: MetaChange[]; mainPageId: string; enPath: string; kept: string[] } | { error: string }> {
  const cols = "id, url, path, locale, page_type, title, meta_description, h1, alternate_page_id";
  const { data: page } = await db.from("seo_pages").select(cols).eq("id", pageId).is("removed_at", null).maybeSingle<PageRow>();
  if (!page) return { error: "Page not found." };
  if (!profile.bilingual) {
    // an English-only website: one page, title and description (the website takes nothing else from the dashboard)
    if (page.locale !== "en") return { error: `${page.path} is not an English page.` };
    const { kept, en } = keepEmptyFields({ en: { title: written.en.title, description: written.en.description }, ar: { title: "x", description: "x" } },
      { en: page, ar: page });
    return {
      changes: [{ page_id: page.id, path: page.path, url: page.url, locale: "en", page_type: page.page_type,
        current: { title: page.title ?? "", description: page.meta_description ?? "" },
        proposed: { title: en.title.trim(), description: en.description.trim() } }],
      mainPageId: page.id, enPath: page.path, kept,
    };
  }
  if (!page.alternate_page_id) {
    return { error: `${page.path} has no ${page.locale === "en" ? "Arabic" : "English"} version linked in the sitemap. English and Arabic must change together.` };
  }
  const { data: alt } = await db.from("seo_pages").select(cols).eq("id", page.alternate_page_id).is("removed_at", null).maybeSingle<PageRow>();
  if (!alt) return { error: "The other-language page was not found." };
  const en = page.locale === "en" ? page : alt, ar = page.locale === "en" ? alt : page;
  const { kept, ...proposed } = keepEmptyFields(written, { en, ar });
  const change = (p: PageRow, locale: "en" | "ar"): MetaChange => ({
    page_id: p.id, path: p.path, url: p.url, locale, page_type: p.page_type,
    current: { title: p.title ?? "", description: p.meta_description ?? "", ...(proposed[locale].h1 !== undefined ? { h1: p.h1 ?? "" } : {}) },
    proposed: { title: proposed[locale].title.trim(), description: proposed[locale].description.trim(),
      ...(proposed[locale].h1 !== undefined ? { h1: proposed[locale].h1!.trim() } : {}), ...cleanBody(proposed[locale]) },
  });
  return { changes: [change(en, "en"), change(ar, "ar")], mainPageId: en.id, enPath: en.path, kept };
}

/** Link changes from internal-link suggestions (1-10), with the English address the website's link markup uses. */
export async function buildLinkChanges(db: SupabaseClient, suggestionIds: string[]): Promise<{ changes: LinkChange[] } | { error: string }> {
  const { data, error } = await db.from("internal_link_suggestions")
    .select("id, anchor_text, context, status, source:seo_pages!internal_link_suggestions_source_page_id_fkey(id, path, url, locale), target:seo_pages!internal_link_suggestions_target_page_id_fkey(id, path, url, locale, alternate_page_id)")
    .in("id", suggestionIds);
  if (error) return { error: error.message };
  type P = { id: string; path: string; url: string; locale: string; alternate_page_id?: string | null };
  const rows = (data ?? []) as unknown as { id: string; anchor_text: string; context: string | null; status: string; source: P | null; target: P | null }[];
  if (rows.length !== suggestionIds.length) return { error: "Some suggestions were not found." };
  const done = rows.find((r) => r.status === "done" || r.status === "dismissed");
  if (done) return { error: `"${done.anchor_text}" is already ${done.status}.` };
  // The website's link markup uses English addresses; it shows the Arabic address on Arabic pages.
  const altIds = rows.filter((r) => r.target?.locale === "ar" && r.target.alternate_page_id).map((r) => r.target!.alternate_page_id!);
  const { data: alts } = altIds.length ? await db.from("seo_pages").select("id, path").in("id", altIds) : { data: [] };
  const altPath = new Map(((alts ?? []) as { id: string; path: string }[]).map((a) => [a.id, a.path]));
  const changes: LinkChange[] = [];
  for (const r of rows) {
    if (!r.source || !r.target) return { error: "A suggestion's page no longer exists." };
    const href = r.target.locale === "en" ? r.target.path : altPath.get(r.target.alternate_page_id ?? "") ?? r.target.path;
    changes.push({
      suggestion_id: r.id, source_page_id: r.source.id, source_path: r.source.path, source_url: r.source.url,
      locale: r.source.locale === "ar" ? "ar" : "en", target_page_id: r.target.id, target_path: r.target.path,
      link_href: decodeURI(href), anchor: r.anchor_text, context: r.context ?? "",
    });
  }
  return { changes };
}

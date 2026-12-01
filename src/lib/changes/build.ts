// Builds a title/description change for a page and its other-language version from the page inventory.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { MetaChange, MetaText } from "./meta";

interface PageRow { id: string; url: string; path: string; locale: string; title: string | null; meta_description: string | null; alternate_page_id: string | null }

export async function buildMetaChanges(db: SupabaseClient, pageId: string, proposed: { en: MetaText; ar: MetaText }):
  Promise<{ changes: MetaChange[]; mainPageId: string; enPath: string } | { error: string }> {
  const cols = "id, url, path, locale, title, meta_description, alternate_page_id";
  const { data: page } = await db.from("seo_pages").select(cols).eq("id", pageId).is("removed_at", null).maybeSingle<PageRow>();
  if (!page) return { error: "Page not found." };
  if (!page.alternate_page_id) {
    return { error: `${page.path} has no ${page.locale === "en" ? "Arabic" : "English"} version linked in the sitemap. English and Arabic must change together.` };
  }
  const { data: alt } = await db.from("seo_pages").select(cols).eq("id", page.alternate_page_id).is("removed_at", null).maybeSingle<PageRow>();
  if (!alt) return { error: "The other-language page was not found." };
  const en = page.locale === "en" ? page : alt, ar = page.locale === "en" ? alt : page;
  const change = (p: PageRow, locale: "en" | "ar"): MetaChange => ({
    page_id: p.id, path: p.path, url: p.url, locale,
    current: { title: p.title ?? "", description: p.meta_description ?? "" },
    proposed: { title: proposed[locale].title.trim(), description: proposed[locale].description.trim() },
  });
  return { changes: [change(en, "en"), change(ar, "ar")], mainPageId: en.id, enPath: en.path };
}

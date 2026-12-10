// Site-wide audit findings that need more than one page: near-duplicate text, and old URLs (not in the sitemap) that
// Google still shows. Pure (no network or database), so the rules are unit-tested; the technical audit job feeds them.
import type { FetchInfo, Issue } from "./analyze";

/** Issue codes these findings own. The crawler never resolves them; each check resolves its own. */
export const NEAR_DUPLICATE_CODES = ["near_duplicate"] as const;
export const OLD_URL_CODES = ["old_url_impressions", "old_url_not_redirected", "old_url_error", "old_url_redirect_chain", "old_url_temporary_redirect"] as const;

const SHINGLE = 5;
/** Passages on more pages than this are template text (menus, CTAs, shared FAQs) and do not make two pages "the same". */
const TEMPLATE_PAGES = 50;

/** Words of a page's visible text: letters and digits in any script, lower case, Arabic diacritics and tatweel dropped. */
export function words(text: string): string[] {
  return text.toLowerCase().replace(/[ً-ٟـ]/g, "").match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? [];
}

function shingles(tokens: string[]): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i + SHINGLE <= tokens.length; i++) set.add(tokens.slice(i, i + SHINGLE).join(" "));
  return set;
}

export interface TextPage { id: string; locale: string; path: string; text: string }
export interface NearDuplicate { page_id: string; similar_to_id: string; similar_to: string; similarity: number; unique_words: number }

/**
 * For each page, the most similar page in the same language by Jaccard similarity of 5-word passages, kept when it is
 * above `threshold` (default 0.8, the same rule as the website's `npm run seo:content-similarity`). Both pages of a
 * pair are reported. `unique_words` counts words in passages found on no other page.
 */
export function nearDuplicates(pages: TextPage[], threshold = 0.8): NearDuplicate[] {
  const docs = pages.map((p) => { const t = words(p.text); return { ...p, tokens: t, sh: shingles(t) }; });
  const df = new Map<string, number>();
  for (const d of docs) for (const s of d.sh) { const k = `${d.locale}|${s}`; df.set(k, (df.get(k) ?? 0) + 1); }

  // candidate pairs share at least one passage that is not template text
  const index = new Map<string, number[]>();
  docs.forEach((d, i) => {
    for (const s of d.sh) {
      const k = `${d.locale}|${s}`;
      const n = df.get(k) ?? 0;
      if (n < 2 || n > TEMPLATE_PAGES) continue;
      (index.get(k) ?? index.set(k, []).get(k)!).push(i);
    }
  });
  const candidates = new Map<number, Set<number>>();
  for (const list of index.values()) {
    for (const i of list) for (const j of list) if (i !== j) (candidates.get(i) ?? candidates.set(i, new Set()).get(i)!).add(j);
  }

  const out: NearDuplicate[] = [];
  docs.forEach((d, i) => {
    let best = -1, bestJ = 0;
    for (const j of candidates.get(i) ?? []) {
      const o = docs[j];
      let inter = 0;
      for (const s of d.sh) if (o.sh.has(s)) inter++;
      const union = d.sh.size + o.sh.size - inter;
      const jac = union ? inter / union : 0;
      if (jac > bestJ || (jac === bestJ && best >= 0 && docs[j].path < docs[best].path)) { bestJ = jac; best = j; }
    }
    if (best < 0 || bestJ <= threshold) return;
    const covered = new Uint8Array(d.tokens.length);
    for (let k = 0; k + SHINGLE <= d.tokens.length; k++) {
      if (df.get(`${d.locale}|${d.tokens.slice(k, k + SHINGLE).join(" ")}`) === 1) covered.fill(1, k, k + SHINGLE);
    }
    out.push({ page_id: d.id, similar_to_id: docs[best].id, similar_to: docs[best].path, similarity: Math.round(bestJ * 100) / 100,
      unique_words: covered.reduce((a, v) => a + v, 0) });
  });
  return out;
}

export interface OldUrl { id: string; url: string; impressions: number; clicks: number }
/** Compares URLs without a trailing slash or case differences (percent-encoding is upper or lower case). */
/** URLs compared without a trailing slash, case or percent-encoding (an Arabic path may come encoded or not). */
export const urlKey = (u: string) => {
  let x = u;
  try { x = decodeURI(u); } catch { /* keep as is */ }
  return x.replace(/\/+$/, "").toLowerCase();
};

/**
 * Issues for an old URL (not in the sitemap) that still had Search Console impressions, from fetching it.
 * `live` holds the sitemap URLs as `urlKey`s. The expected case, a single permanent redirect to a live page, is `info`: the
 * impressions move to the new page as Google recrawls.
 */
export function classifyOldUrl(u: OldUrl, info: FetchInfo | null, live: Set<string>, error?: string): Issue[] {
  const base = { impressions: u.impressions, clicks: u.clicks };
  if (!info) return [{ code: "old_url_error", severity: "warning", details: { ...base, error: error ?? "could not be fetched" } }];
  if (info.offsiteRedirect) return [{ code: "old_url_error", severity: "warning", details: { ...base, error: "redirects to another site", to: info.offsiteRedirect } }];
  const hops = info.redirectChain.length;
  if (info.status >= 400 || info.status === 0) {
    return [{ code: "old_url_error", severity: "warning", details: { ...base, status: info.status, ...(hops ? { to: info.finalUrl } : {}) } }];
  }
  if (hops === 0) return [{ code: "old_url_not_redirected", severity: "warning", details: { ...base, status: info.status } }];

  const issues: Issue[] = [];
  const temporary = (info.redirectStatuses ?? []).filter((s) => s === 302 || s === 303 || s === 307);
  if (hops > 1) issues.push({ code: "old_url_redirect_chain", severity: "warning", details: { ...base, hops, chain: [...info.redirectChain, info.finalUrl] } });
  if (temporary.length) issues.push({ code: "old_url_temporary_redirect", severity: "warning", details: { ...base, statuses: info.redirectStatuses } });
  const inSitemap = live.has(urlKey(info.finalUrl));
  if (!issues.length) {
    issues.push({ code: "old_url_impressions", severity: inSitemap ? "info" : "warning",
      details: { ...base, to: info.finalUrl, ...(inSitemap ? {} : { target_in_sitemap: false }) } });
  }
  return issues;
}

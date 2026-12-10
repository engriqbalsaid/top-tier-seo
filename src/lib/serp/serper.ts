// Serper.dev Google search API: organic results for a query, for a given country (gl), language (hl) and
// location. Used for daily rank tracking in Dubai. Since Google dropped num=100 (Sept 2025) a request returns
// about 10 results, so deeper positions need one request per results page (serperTopResults).
// Serper's Google search accepts q, location, gl, hl, num, autocorrect, tbs and page only: it has no device
// option, so these are desktop results (mobile positions come from Search Console, see gsc-sync).
import { bareDomain } from "@/lib/moz/client";

export interface SerpResult { position: number; link: string; title?: string; snippet?: string }
/** One business in Google's local (map) pack, as Serper returns it in `places`. */
export interface LocalPlace { position: number; title: string; cid: string | null; website: string | null }
/** localPack: the map pack on this results page, or null when Google showed none. */
export interface SerpPage { organic: SerpResult[]; features: string[]; localPack: LocalPlace[] | null }

/** The local pack in a Serper search response (`places`, or `localResults` in older responses). */
export function parseLocalPack(body: Record<string, unknown>): LocalPlace[] | null {
  const raw = Array.isArray(body.places) ? body.places : Array.isArray(body.localResults) ? body.localResults : null;
  if (!raw?.length) return null;
  const out: LocalPlace[] = [];
  raw.forEach((x, i) => {
    const r = x as { position?: unknown; title?: unknown; cid?: unknown; website?: unknown };
    if (typeof r.title !== "string" || !r.title.trim()) return;
    out.push({ position: typeof r.position === "number" ? r.position : i + 1, title: r.title.trim(),
      cid: r.cid == null ? null : String(r.cid), website: typeof r.website === "string" ? r.website : null });
  });
  return out.length ? out.sort((a, b) => a.position - b.position) : null;
}

const nameKey = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Our position in a local pack: by Google Business Profile CID when set, otherwise by the website address, otherwise
 * by the business name (the listing title contains the whole name, e.g. "<name> LLC"). Null when we are not in it.
 */
export function localPackPosition(pack: LocalPlace[] | null, me: { domain: string; name?: string | null; cid?: string | null }): number | null {
  if (!pack) return null;
  const name = me.name ? nameKey(me.name) : "";
  const hit = pack.find((p) => (me.cid && p.cid === me.cid) || (p.website && hostMatches(p.website, bareDomain(me.domain)))
    || (name.length >= 4 && ` ${nameKey(p.title)} `.includes(` ${name} `)));
  return hit?.position ?? null;
}

const FEATURES: Record<string, string> = {
  answerBox: "answer_box", knowledgeGraph: "knowledge_graph", peopleAlsoAsk: "people_also_ask",
  places: "local_pack", localResults: "local_pack", topStories: "top_stories", images: "images", videos: "videos",
};

export async function serperSearch(o: { apiKey: string; fetchImpl?: typeof fetch; signal?: AbortSignal },
  q: string, hl: "en" | "ar", location = "Dubai,Dubai,United Arab Emirates", page = 1): Promise<SerpPage> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(45_000);
  const res = await fetchImpl("https://google.serper.dev/search", {
    method: "POST",
    headers: { "X-API-KEY": o.apiKey, "content-type": "application/json" },
    body: JSON.stringify({ q, gl: "ae", hl, location, num: 10, ...(page > 1 ? { page } : {}) }),
    signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) throw new Error(`Serper HTTP ${res.status}: ${String((body as { message?: string } | null)?.message ?? "no response")}`);
  const organic = (Array.isArray(body.organic) ? body.organic : [])
    .map((r) => r as { position?: number; link?: string; title?: unknown; snippet?: unknown })
    .filter((r): r is SerpResult => typeof r.position === "number" && typeof r.link === "string")
    .map((r) => ({ position: r.position, link: r.link,
      ...(typeof r.title === "string" ? { title: r.title } : {}), ...(typeof r.snippet === "string" ? { snippet: r.snippet } : {}) }));
  const features = [...new Set(Object.keys(body).filter((k) => FEATURES[k] && (Array.isArray(body[k]) ? (body[k] as unknown[]).length > 0 : !!body[k])).map((k) => FEATURES[k]))];
  return { organic, features, localPack: parseLocalPack(body) };
}

/** Results pages checked per keyword by default: 3 pages = Google's top 30. */
export const RANK_DEPTH_PAGES = 3;

/**
 * Up to `pages` results pages for a query (10 results each), with positions made absolute across pages. Stops early when a page comes back short. Features and the local pack come from the first page.
 */
export async function serperTopResults(o: { apiKey: string; fetchImpl?: typeof fetch; signal?: AbortSignal },
  q: string, hl: "en" | "ar", pages = RANK_DEPTH_PAGES, onRequest?: () => void): Promise<SerpPage> {
  const organic: SerpResult[] = [];
  let features: string[] = [];
  let localPack: LocalPlace[] | null = null;
  for (let p = 1; p <= pages; p++) {
    onRequest?.();
    const res = await serperSearch(o, q, hl, undefined, p);
    if (p === 1) { features = res.features; localPack = res.localPack; }
    // Pages after the first may be numbered 1-10 again or continue (11-20); make them absolute either way.
    const offset = p > 1 && res.organic.every((r) => r.position <= 10) ? (p - 1) * 10 : 0;
    for (const r of res.organic) organic.push({ ...r, position: r.position + offset });
    if (res.organic.length < 10 || o.signal?.aborted) break;
  }
  return { organic, features, localPack };
}

const hostMatches = (link: string, domain: string) => {
  try {
    const h = bareDomain(new URL(link).hostname);
    return h === domain || h.endsWith(`.${domain}`);
  } catch { return false; }
};

/** The host of a result link without "www.", or null when the link is not a valid URL. */
export function resultDomain(link: string): string | null {
  try { return bareDomain(new URL(link).hostname) || null; } catch { return null; }
}

/** Best (lowest) position of a domain in a result list, with the ranking URL. */
export function positionOf(organic: SerpResult[], domain: string): SerpResult | null {
  const d = bareDomain(domain);
  return organic.filter((r) => hostMatches(r.link, d)).sort((a, b) => a.position - b.position)[0] ?? null;
}

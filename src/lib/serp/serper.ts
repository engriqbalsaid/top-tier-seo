// Serper.dev Google search API: one request returns up to 100 organic results for a query, for a
// given country (gl), language (hl) and location. Used for daily rank tracking in Dubai.
import { bareDomain } from "@/lib/moz/client";

export interface SerpResult { position: number; link: string }
export interface SerpPage { organic: SerpResult[]; features: string[] }

const FEATURES: Record<string, string> = {
  answerBox: "answer_box", knowledgeGraph: "knowledge_graph", peopleAlsoAsk: "people_also_ask",
  places: "local_pack", localResults: "local_pack", topStories: "top_stories", images: "images", videos: "videos",
};

export async function serperSearch(o: { apiKey: string; fetchImpl?: typeof fetch; signal?: AbortSignal },
  q: string, hl: "en" | "ar", location = "Dubai,Dubai,United Arab Emirates", num = 100): Promise<SerpPage> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(45_000);
  const res = await fetchImpl("https://google.serper.dev/search", {
    method: "POST",
    headers: { "X-API-KEY": o.apiKey, "content-type": "application/json" },
    body: JSON.stringify({ q, gl: "ae", hl, location, num }),
    signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) throw new Error(`Serper HTTP ${res.status}: ${String((body as { message?: string } | null)?.message ?? "no response")}`);
  const organic = (Array.isArray(body.organic) ? body.organic : [])
    .map((r) => r as { position?: number; link?: string })
    .filter((r): r is SerpResult => typeof r.position === "number" && typeof r.link === "string");
  const features = [...new Set(Object.keys(body).filter((k) => FEATURES[k] && (Array.isArray(body[k]) ? (body[k] as unknown[]).length > 0 : !!body[k])).map((k) => FEATURES[k]))];
  return { organic, features };
}

const hostMatches = (link: string, domain: string) => {
  try {
    const h = bareDomain(new URL(link).hostname);
    return h === domain || h.endsWith(`.${domain}`);
  } catch { return false; }
};

/** Best (lowest) position of a domain in a result list, with the ranking URL. */
export function positionOf(organic: SerpResult[], domain: string): SerpResult | null {
  const d = bareDomain(domain);
  return organic.filter((r) => hostMatches(r.link, d)).sort((a, b) => a.position - b.position)[0] ?? null;
}

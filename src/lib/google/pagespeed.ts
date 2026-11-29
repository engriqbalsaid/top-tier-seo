// PageSpeed Insights API v5 (mobile). Real-user Core Web Vitals (CrUX "field" data) are preferred when Google
// has them for the URL; otherwise the Lighthouse lab values are used (no INP in the lab).
export interface PsiResult { performance_score: number | null; lcp_ms: number | null; cls: number | null; inp_ms: number | null; source: "field" | "lab" }

type Metric = { percentile?: number };
interface PsiResponse {
  loadingExperience?: { metrics?: Record<string, Metric>; origin_fallback?: boolean };
  lighthouseResult?: { categories?: { performance?: { score?: number | null } }; audits?: Record<string, { numericValue?: number }> };
  error?: { message?: string };
}

export function parsePsi(r: PsiResponse): PsiResult {
  const score = r.lighthouseResult?.categories?.performance?.score;
  const audits = r.lighthouseResult?.audits ?? {};
  const field = r.loadingExperience?.metrics;
  const fieldOk = !!field && !r.loadingExperience?.origin_fallback && field.LARGEST_CONTENTFUL_PAINT_MS?.percentile != null;
  return fieldOk ? {
    performance_score: score == null ? null : Math.round(score * 100),
    lcp_ms: field!.LARGEST_CONTENTFUL_PAINT_MS?.percentile ?? null,
    cls: field!.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile != null ? field!.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile / 100 : null,
    inp_ms: field!.INTERACTION_TO_NEXT_PAINT?.percentile ?? null,
    source: "field",
  } : {
    performance_score: score == null ? null : Math.round(score * 100),
    lcp_ms: audits["largest-contentful-paint"]?.numericValue != null ? Math.round(audits["largest-contentful-paint"].numericValue!) : null,
    cls: audits["cumulative-layout-shift"]?.numericValue ?? null,
    inp_ms: null,
    source: "lab",
  };
}

export async function runPagespeed(url: string, o: { apiKey?: string; fetchImpl: typeof fetch; signal: AbortSignal }): Promise<PsiResult> {
  const qs = new URLSearchParams({ url, strategy: "mobile", category: "performance" });
  if (o.apiKey) qs.set("key", o.apiKey);
  const res = await o.fetchImpl(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${qs}`, {
    signal: AbortSignal.any([o.signal, AbortSignal.timeout(120_000)]),
  });
  const body = (await res.json().catch(() => ({}))) as PsiResponse;
  if (!res.ok) throw new Error(`PageSpeed ${res.status}: ${body.error?.message ?? "request failed"}`);
  return parsePsi(body);
}

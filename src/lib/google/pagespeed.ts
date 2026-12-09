// PageSpeed Insights API v5 (mobile). One call returns two different kinds of data, kept apart:
//  * field: real Chrome users over the last 28 days (Chrome UX Report, 75th percentile), an ACTUAL measurement.
//    For the page itself when Google has enough visits to it, otherwise for the whole site (origin), otherwise none.
//  * lab: one simulated Lighthouse load on a throttled phone, an ESTIMATE (it has no INP).
// The page's headline Core Web Vitals use the page's own field data when there is some, otherwise the lab values.

export interface FieldData {
  /** "url": real users of this page; "origin": real users of the whole site (Google has too few visits to this page) */
  scope: "url" | "origin";
  lcp_ms: number | null; cls: number | null; inp_ms: number | null; fcp_ms: number | null;
  /** Google's overall rating: FAST (all good), AVERAGE (needs improvement) or SLOW (poor) */
  category: "FAST" | "AVERAGE" | "SLOW" | null;
}
export interface LabData { lcp_ms: number | null; cls: number | null; tbt_ms: number | null }

export interface PsiResult {
  performance_score: number | null; lcp_ms: number | null; cls: number | null; inp_ms: number | null; source: "field" | "lab";
  lab: LabData;
  field: FieldData | null;
}

type Metric = { percentile?: number };
type Experience = { metrics?: Record<string, Metric>; origin_fallback?: boolean; overall_category?: string };
interface PsiResponse {
  loadingExperience?: Experience;
  originLoadingExperience?: Experience;
  lighthouseResult?: { categories?: { performance?: { score?: number | null } }; audits?: Record<string, { numericValue?: number }> };
  error?: { message?: string };
}

const CATEGORIES = new Set(["FAST", "AVERAGE", "SLOW"]);

function fieldOf(e: Experience | undefined, scope: FieldData["scope"]): FieldData | null {
  const m = e?.metrics;
  if (!m || m.LARGEST_CONTENTFUL_PAINT_MS?.percentile == null) return null;
  const cls = m.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile;
  return {
    scope,
    lcp_ms: m.LARGEST_CONTENTFUL_PAINT_MS.percentile,
    cls: cls != null ? cls / 100 : null,          // CrUX reports CLS × 100
    inp_ms: m.INTERACTION_TO_NEXT_PAINT?.percentile ?? null,
    fcp_ms: m.FIRST_CONTENTFUL_PAINT_MS?.percentile ?? null,
    category: e?.overall_category && CATEGORIES.has(e.overall_category) ? e.overall_category as FieldData["category"] : null,
  };
}

export function parsePsi(r: PsiResponse): PsiResult {
  const score = r.lighthouseResult?.categories?.performance?.score;
  const audits = r.lighthouseResult?.audits ?? {};
  const num = (k: string) => audits[k]?.numericValue;
  const lab: LabData = {
    lcp_ms: num("largest-contentful-paint") != null ? Math.round(num("largest-contentful-paint")!) : null,
    cls: num("cumulative-layout-shift") ?? null,
    tbt_ms: num("total-blocking-time") != null ? Math.round(num("total-blocking-time")!) : null,
  };
  // the page's own data, unless Google filled it in from the whole site
  const own = r.loadingExperience?.origin_fallback ? null : fieldOf(r.loadingExperience, "url");
  const field = own ?? fieldOf(r.originLoadingExperience, "origin") ?? (r.loadingExperience?.origin_fallback ? fieldOf(r.loadingExperience, "origin") : null);
  const performance_score = score == null ? null : Math.round(score * 100);
  return own
    ? { performance_score, lcp_ms: own.lcp_ms, cls: own.cls, inp_ms: own.inp_ms, source: "field", lab, field }
    : { performance_score, lcp_ms: lab.lcp_ms, cls: lab.cls, inp_ms: null, source: "lab", lab, field };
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

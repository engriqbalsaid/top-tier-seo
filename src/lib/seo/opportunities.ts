// SEO growth opportunities: classifies Search Console queries by position band and ranks them.
//
// Actual data (from Search Console, never changed here): clicks, impressions, CTR, average position, the ranking page.
// Worked out here, and labelled in the UI as such:
//   - intent: a rule-based guess from the words in the query;
//   - business relevance: from the type of page Google shows and the query's wording;
//   - priority score (0–100): a documented weighting of impressions, position, relevance and intent;
//   - expected extra clicks: an ESTIMATE from your own CTR at the target position (or a generic curve when your own
//     data is too thin), never a promise.

export type Band = "A" | "B" | "C" | "D";
export type Intent = "transactional" | "commercial" | "informational" | "navigational" | "unclear";
export type Relevance = "high" | "medium" | "low";
export type OppStatus = "new" | "planned" | "in_progress" | "done" | "dismissed";

export const BANDS: { key: Band; label: string; range: string; goal: string }[] = [
  { key: "A", label: "A · Page 1, no clicks", range: "Positions 1–10, 0 clicks", goal: "Win the click: title, description and snippet." },
  { key: "B", label: "B · Page 2", range: "Positions 11–20", goal: "Push onto page 1: on-page relevance and internal links." },
  { key: "C", label: "C · Pages 3–5", range: "Positions 21–50", goal: "Cover the topic properly: content sections, FAQs." },
  { key: "D", label: "D · Beyond page 5", range: "Positions 51+", goal: "Long-term: check the page match; a new page only for real services." },
];

export const STATUSES: { key: OppStatus; label: string }[] = [
  { key: "new", label: "New" },
  { key: "planned", label: "Planned" },
  { key: "in_progress", label: "In progress" },
  { key: "done", label: "Done" },
  { key: "dismissed", label: "Dismissed" },
];
export const OPEN_STATUSES: OppStatus[] = ["new", "planned", "in_progress"];

/** A row from the growth_opportunities RPC. */
export interface OpportunityRow {
  query_id: string; query: string; locale: string;
  clicks: number; impressions: number; avg_position: number | null;
  page_id: string | null; path: string | null; url: string | null; page_type: string | null; page_count: number;
  in_title: boolean | null; in_h1: boolean | null; in_text: boolean | null;
  search_volume: number | null; difficulty: number | null;
  status: OppStatus; status_note: string | null; status_updated_at: string | null;
}

export interface Opportunity extends OpportunityRow {
  band: Band;
  ctr: number;
  intent: Intent;
  relevance: Relevance;
  relevanceReason: string;
  actions: string[];
  priority: number;
  targetPosition: number;
  /** Estimated extra clicks per 28 days if the query reached targetPosition. An estimate, not a measurement. */
  estClicks28d: number;
  estSource: "site" | "generic";
}

/** A query is an opportunity in band A only when it is on page 1 with no clicks; page-1 queries with clicks are not listed. */
export function bandFor(position: number | null, clicks: number): Band | null {
  if (position == null || !Number.isFinite(position)) return null;
  if (position <= 10.5) return clicks === 0 ? "A" : null;
  if (position <= 20.5) return "B";
  if (position <= 50.5) return "C";
  return "D";
}

// ------------------------------------------------------------------- intent (rule-based guess)
const words = (q: string) => q.toLowerCase().split(/[\s\p{P}]+/u).filter(Boolean);
const hasAny = (ws: string[], q: string, list: string[]) =>
  list.some((t) => (t.includes(" ") ? q.toLowerCase().includes(t) : ws.includes(t)));

/** Top Tier's brand names (the default); other websites pass their own (companies.brand_names). */
export const DEFAULT_BRAND_TERMS = ["top tier", "toptier", "toptiertechservices", "توب تير"];
const PRICE = ["price", "prices", "pricing", "cost", "costs", "rate", "rates", "charges", "fee", "fees", "quote", "quotation",
  "cheap", "affordable", "سعر", "اسعار", "أسعار", "تكلفة", "تكاليف", "رخيص"];
const QUESTION_START = ["how", "why", "what", "when", "which", "who", "is", "are", "can", "should", "does", "do",
  "كيف", "لماذا", "ما", "ماذا", "متى", "هل", "كم"];
const INFO = ["diy", "guide", "tips", "meaning", "ways", "ideas", "causes", "signs", "difference", "طريقة", "اسباب", "أسباب", "نصائح"];
const COMMERCIAL = ["best", "top", "vs", "versus", "review", "reviews", "compare", "comparison", "recommended", "افضل", "أفضل"];
const TRANSACTIONAL = ["near me", "company", "companies", "service", "services", "contractor", "contractors", "repair", "fix", "fixing",
  "installation", "install", "replacement", "cleaning", "maintenance", "emergency", "24/7", "book", "booking", "hire", "technician",
  "plumber", "electrician", "handyman", "painter", "painting", "renovation", "fit out", "fitout",
  "شركة", "شركات", "خدمة", "خدمات", "صيانة", "تصليح", "اصلاح", "إصلاح", "تركيب", "تنظيف", "فني", "سباك", "كهربائي", "رقم", "قريب"];

/** `brandTerms`: the website's own names; a search for them is navigational. */
export function classifyIntent(query: string, brandTerms: string[] = DEFAULT_BRAND_TERMS): Intent {
  const ws = words(query);
  if (!ws.length) return "unclear";
  if (hasAny(ws, query, brandTerms.map((t) => t.toLowerCase()))) return "navigational";
  if (hasAny(ws, query, PRICE)) return "transactional";
  if (QUESTION_START.includes(ws[0]) || hasAny(ws, query, INFO)) return "informational";
  if (hasAny(ws, query, COMMERCIAL)) return "commercial";
  if (hasAny(ws, query, TRANSACTIONAL)) return "transactional";
  return "unclear";
}

// ------------------------------------------------------------------- business relevance
// Queries about jobs, training or products to buy are not leads for a home-services company.
const NOT_A_LEAD = ["job", "jobs", "vacancy", "vacancies", "salary", "career", "careers", "hiring", "course", "courses", "training",
  "certificate", "license", "licence", "pdf", "wikipedia", "amazon", "noon", "dubizzle", "for sale", "buy", "shop",
  "وظائف", "وظيفة", "راتب", "دورة", "دورات", "للبيع", "شراء"];
const SERVICE_PAGES = new Set(["home", "service", "sub_service", "service_area", "area"]);

export function classifyRelevance(query: string, pageType: string | null, intent: Intent): { relevance: Relevance; reason: string } {
  if (hasAny(words(query), query, NOT_A_LEAD)) return { relevance: "low", reason: "Looks like a job, training or shopping search, not a service lead." };
  if (pageType && SERVICE_PAGES.has(pageType)) {
    if (intent === "informational") return { relevance: "medium", reason: "Shows a service page, but the searcher wants information." };
    return { relevance: "high", reason: "Shows a service page for a service you offer." };
  }
  if (pageType === "blog") {
    if (intent === "transactional" || intent === "commercial") return { relevance: "medium", reason: "Buying-intent search landing on a blog post: a service page may serve it better." };
    return { relevance: "medium", reason: "Informational search on a blog post: brand reach, fewer direct leads." };
  }
  return { relevance: "low", reason: pageType ? "Shows a page that is not about a service." : "No page found for this query yet." };
}

// ------------------------------------------------------------------- click estimate
/** Generic organic CTR by position (rounded), used only when the site's own data is too thin. Labelled as generic. */
export const GENERIC_CTR: Record<number, number> = {
  1: 0.28, 2: 0.15, 3: 0.1, 4: 0.07, 5: 0.05, 6: 0.04, 7: 0.03, 8: 0.025, 9: 0.02, 10: 0.018,
  11: 0.012, 12: 0.011, 13: 0.01, 14: 0.009, 15: 0.008, 16: 0.007, 17: 0.007, 18: 0.006, 19: 0.006, 20: 0.005, 21: 0.003,
};
/** Minimum impressions at a position before your own CTR there is trusted over the generic curve. */
export const MIN_CURVE_IMPRESSIONS = 300;

export type CtrCurve = Map<number, { ctr: number; source: "site" | "generic" }>;

/** Builds the CTR curve from gsc_ctr_by_position rows, falling back position by position to GENERIC_CTR. */
export function buildCtrCurve(rows: { pos: number; clicks: number; impressions: number }[]): CtrCurve {
  const byPos = new Map(rows.map((r) => [Number(r.pos), r]));
  const curve: CtrCurve = new Map();
  for (let p = 1; p <= 21; p++) {
    const r = byPos.get(p);
    curve.set(p, r && Number(r.impressions) >= MIN_CURVE_IMPRESSIONS
      ? { ctr: Number(r.clicks) / Number(r.impressions), source: "site" }
      : { ctr: GENERIC_CTR[p], source: "generic" });
  }
  return curve;
}

const ctrAt = (curve: CtrCurve, position: number) => curve.get(Math.min(21, Math.max(1, Math.round(position))))!;

/** Where a query could realistically get to next: the band's goal, not position 1. */
export function targetPosition(band: Band, position: number): number {
  switch (band) {
    case "A": return Math.max(1, Math.round(position));   // same position: the gap is CTR, not ranking
    case "B": return 8;
    case "C": return 15;
    case "D": return 30;
  }
}

// ------------------------------------------------------------------- recommended actions
export function recommendActions(r: Pick<OpportunityRow, "query" | "in_title" | "in_h1" | "in_text" | "page_count" | "page_id" | "page_type">,
  band: Band, relevance: Relevance, intent: Intent): string[] {
  const out: string[] = [];
  if (!r.page_id) return ["No page of yours shows for this query yet: decide whether a page should target it."];
  if (relevance === "low") out.push("Low business value: act only if this is a service you offer.");
  const missing = [r.in_title === false && "title", r.in_h1 === false && "H1"].filter(Boolean) as string[];
  switch (band) {
    case "A":
      out.push("Rewrite the title and meta description so the snippet answers this search and invites the click.");
      if (missing.length) out.push(`Use the query's words in the ${missing.join(" and ")}.`);
      if (r.page_type !== "blog" && intent !== "informational") out.push("Check FAQ / Service schema so the result shows rich details.");
      break;
    case "B":
      if (missing.length) out.push(`Use the query's words in the ${missing.join(" and ")}.`);
      if (r.in_text === false) out.push("Add a section that answers this search in the page text.");
      out.push("Add internal links to this page from related service and area pages, with descriptive anchors.");
      break;
    case "C":
      if (r.in_text === false) out.push("Cover this topic on the page: a dedicated section or FAQ answer.");
      else out.push("Expand the depth of the section that covers this topic; add an FAQ answer.");
      if (missing.length) out.push(`Consider the query's words in the ${missing.join(" and ")} if it is the page's main topic.`);
      out.push("Add internal links from related pages.");
      break;
    case "D":
      out.push(r.in_text === false
        ? "The page barely covers this: decide whether another page fits better, or a new page for a service you offer."
        : "Long-term target: strengthen the page's authority (internal and external links) before rewriting it.");
      break;
  }
  if (r.page_count >= 2) out.push("Several of your pages show for this query: check Cannibalization before editing.");
  return out;
}

// ------------------------------------------------------------------- priority score
const INTENT_WEIGHT: Record<Intent, number> = { transactional: 1, commercial: 0.8, navigational: 0.5, informational: 0.5, unclear: 0.5 };
const RELEVANCE_WEIGHT: Record<Relevance, number> = { high: 1, medium: 0.6, low: 0.1 };

/** How close a position is to winning clicks: 1 on page one, falling through pages 2–5, low beyond. */
export function reachFactor(position: number): number {
  if (position <= 10.5) return 1;
  if (position <= 20.5) return 0.9 - (position - 11) * 0.02;
  if (position <= 50.5) return 0.6 - (position - 21) * 0.01;
  return 0.15;
}

/**
 * Priority 0–100 = impressions 40 (log scale, 10,000+ in the period = full) + position 25 + business relevance 25 + intent 10.
 */
export function priorityScore(impressions: number, position: number, relevance: Relevance, intent: Intent): number {
  const volume = Math.min(1, Math.log10(Math.max(0, impressions) + 1) / 4);
  return Math.round(40 * volume + 25 * reachFactor(position) + 25 * RELEVANCE_WEIGHT[relevance] + 10 * INTENT_WEIGHT[intent]);
}

/** Classifies and scores the RPC rows. Queries on page 1 that already get clicks are left out. */
export function buildOpportunities(rows: OpportunityRow[], curve: CtrCurve, periodDays: number, brandTerms: string[] = DEFAULT_BRAND_TERMS): Opportunity[] {
  const scale = 28 / Math.max(1, periodDays);
  const out: Opportunity[] = [];
  for (const raw of rows) {
    const r = { ...raw, clicks: Number(raw.clicks), impressions: Number(raw.impressions),
      avg_position: raw.avg_position == null ? null : Number(raw.avg_position), page_count: Number(raw.page_count ?? 0) };
    const band = bandFor(r.avg_position, r.clicks);
    if (!band || r.avg_position == null) continue;
    const ctr = r.impressions > 0 ? r.clicks / r.impressions : 0;
    const intent = classifyIntent(r.query, brandTerms);
    const { relevance, reason } = classifyRelevance(r.query, r.page_type, intent);
    const target = targetPosition(band, r.avg_position);
    const t = ctrAt(curve, target);
    const est = Math.max(0, r.impressions * scale * (t.ctr - ctr));
    out.push({
      ...r, band, ctr, intent, relevance, relevanceReason: reason,
      actions: recommendActions(r, band, relevance, intent),
      priority: priorityScore(r.impressions, r.avg_position, relevance, intent),
      targetPosition: target, estClicks28d: Math.round(est * 10) / 10, estSource: t.source,
    });
  }
  return out.sort((a, b) => b.priority - a.priority || b.impressions - a.impressions || a.query.localeCompare(b.query));
}

// ------------------------------------------------------------------- filters
export interface OppFilters {
  band: Band | "all"; intent: Intent | "all"; relevance: Relevance | "all"; status: "open" | OppStatus | "all"; lang: "all" | "en" | "ar";
  sort: "priority" | "impressions" | "position" | "estimate"; q: string;
}
type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const pick = <T extends string>(v: string, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);

export function parseOppFilters(sp: Params): OppFilters {
  return {
    band: pick(one(sp.band), ["all", "A", "B", "C", "D"] as const, "all"),
    intent: pick(one(sp.intent), ["all", "transactional", "commercial", "informational", "navigational", "unclear"] as const, "all"),
    relevance: pick(one(sp.relevance), ["all", "high", "medium", "low"] as const, "all"),
    status: pick(one(sp.status), ["open", "all", "new", "planned", "in_progress", "done", "dismissed"] as const, "open"),
    lang: pick(one(sp.lang), ["all", "en", "ar"] as const, "all"),
    sort: pick(one(sp.sort), ["priority", "impressions", "position", "estimate"] as const, "priority"),
    q: one(sp.q).trim().slice(0, 100),
  };
}

export function filterOpportunities(list: Opportunity[], f: OppFilters): Opportunity[] {
  const needle = f.q.toLowerCase();
  const out = list.filter((o) =>
    (f.band === "all" || o.band === f.band) &&
    (f.intent === "all" || o.intent === f.intent) &&
    (f.relevance === "all" || o.relevance === f.relevance) &&
    (f.lang === "all" || o.locale === f.lang) &&
    (f.status === "all" || (f.status === "open" ? OPEN_STATUSES.includes(o.status) : o.status === f.status)) &&
    (!needle || o.query.toLowerCase().includes(needle) || (o.path ?? "").toLowerCase().includes(needle)));
  const by: Record<OppFilters["sort"], (a: Opportunity, b: Opportunity) => number> = {
    priority: (a, b) => b.priority - a.priority || b.impressions - a.impressions,
    impressions: (a, b) => b.impressions - a.impressions,
    position: (a, b) => (a.avg_position ?? 999) - (b.avg_position ?? 999),
    estimate: (a, b) => b.estClicks28d - a.estClicks28d,
  };
  return [...out].sort(by[f.sort]);
}

// ------------------------------------------------------------------- CSV
const cell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  // a leading = + - @ would run as a formula in a spreadsheet
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function opportunitiesCsv(list: Opportunity[]): string {
  const head = ["band", "query", "language", "impressions", "clicks", "ctr", "avg_position", "url", "intent_guess", "business_relevance",
    "moz_difficulty", "moz_volume", "priority_score", "est_extra_clicks_28d_ESTIMATE", "estimate_basis", "recommended_actions", "status"];
  const lines = list.map((o) => [o.band, o.query, o.locale, o.impressions, o.clicks, (o.ctr * 100).toFixed(2) + "%", o.avg_position, o.url,
    o.intent, o.relevance, o.difficulty, o.search_volume, o.priority, o.estClicks28d,
    o.estSource === "site" ? "your CTR at target position" : "generic CTR curve", o.actions.join(" | "), o.status].map(cell).join(","));
  return [head.join(","), ...lines].join("\r\n") + "\r\n";
}

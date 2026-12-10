// Measured gaps between our ranking page and the pages Google puts above it for one keyword. Pure and rule-based:
// every gap states the counts it is based on, so it can be checked on the pages themselves. A gap is reported only
// when at least half of the measured pages above us share the trait, and at least 2 pages were measured.

export interface ComparedPage {
  position: number;
  domain: string;
  title: string | null;
  h1: string | null;
  headings: { level: number; text: string }[];
  word_count: number | null;
  faq_count: number | null;
  schema_types: string[];
  images_total: number | null;
  modified_on: string | null;
}

export interface Gap { code: string; text: string }

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

const norm = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const STOP = new Set(["in", "the", "and", "for", "a", "of", "to", "near", "me", "في", "و", "من"]);

/** Whether every meaningful word of the keyword appears in the text (any order). */
export function containsKeyword(text: string | null, keyword: string): boolean {
  if (!text) return false;
  const words = new Set(norm(text).split(" "));
  const kw = norm(keyword).split(" ").filter((w) => w && !STOP.has(w));
  return kw.length > 0 && kw.every((w) => words.has(w) || [...words].some((x) => x.startsWith(w) && x.length - w.length <= 2));
}

const SCHEMA_GROUPS: { label: string; test: RegExp }[] = [
  { label: "FAQPage", test: /^FAQPage$/ },
  { label: "local business (LocalBusiness or a trade type)", test: /LocalBusiness|HomeAndConstructionBusiness|HVACBusiness|Plumber|Electrician|RoofingContractor|GeneralContractor|ProfessionalService|HousePainter|Locksmith|MovingCompany/ },
  { label: "Service", test: /^Service$/ },
  { label: "reviews or ratings (AggregateRating / Review)", test: /^(AggregateRating|Review)$/ },
  { label: "BreadcrumbList", test: /^BreadcrumbList$/ },
  { label: "HowTo", test: /^HowTo$/ },
];

const share = (n: number, of: number) => `${n} of the ${of} pages above you`;

export function compareWithAbove(keyword: string, ours: ComparedPage, above: ComparedPage[], today: string): Gap[] {
  const them = above.filter((p) => p.word_count != null);
  const n = them.length;
  if (n < 2) return [];
  const half = Math.ceil(n / 2);
  const gaps: Gap[] = [];

  const words = median(them.map((p) => p.word_count ?? 0)), ourWords = ours.word_count ?? 0;
  if (ourWords < words * 0.7 && words - ourWords >= 150) {
    gaps.push({ code: "fewer_words", text: `The pages above you have a median of ${words.toLocaleString("en")} words; yours has ${ourWords.toLocaleString("en")}. Cover the topics they cover (see their headings) rather than adding filler.` });
  }

  const subtopics = (p: ComparedPage) => p.headings.filter((h) => h.level <= 3).length;
  const heads = median(them.map(subtopics)), ourHeads = subtopics(ours);
  if (ourHeads < heads * 0.6 && heads - ourHeads >= 4) {
    gaps.push({ code: "fewer_sections", text: `The pages above you have a median of ${heads} H2/H3 sections; yours has ${ourHeads}.` });
  }

  const withFaq = them.filter((p) => (p.faq_count ?? 0) > 0);
  if (withFaq.length >= half && !(ours.faq_count ?? 0)) {
    gaps.push({ code: "no_faq", text: `${share(withFaq.length, n)} answer FAQs (median ${median(withFaq.map((p) => p.faq_count ?? 0))} questions); yours has none.` });
  }

  for (const g of SCHEMA_GROUPS) {
    const has = (p: ComparedPage) => p.schema_types.some((t) => g.test.test(t));
    const count = them.filter(has).length;
    if (count >= half && !has(ours)) gaps.push({ code: `schema:${g.label.split(" ")[0]}`, text: `${share(count, n)} use ${g.label} structured data; yours does not.` });
  }

  const titled = them.filter((p) => containsKeyword(p.title, keyword)).length;
  if (titled >= half && !containsKeyword(ours.title, keyword)) {
    gaps.push({ code: "keyword_title", text: `${share(titled, n)} use the words of "${keyword}" in their title; yours does not.` });
  }
  const h1d = them.filter((p) => containsKeyword(p.h1, keyword)).length;
  if (h1d >= half && !containsKeyword(ours.h1, keyword)) {
    gaps.push({ code: "keyword_h1", text: `${share(h1d, n)} use the words of "${keyword}" in their H1; yours does not.` });
  }

  const imgs = median(them.map((p) => p.images_total ?? 0)), ourImgs = ours.images_total ?? 0;
  if (ourImgs < imgs * 0.5 && imgs - ourImgs >= 4) {
    gaps.push({ code: "fewer_images", text: `The pages above you show a median of ${imgs} images; yours shows ${ourImgs}. Real photos of your work help.` });
  }

  const yearAgo = new Date(new Date(today).getTime() - 365 * 86_400_000).toISOString().slice(0, 10);
  const fresh = them.filter((p) => p.modified_on && p.modified_on >= yearAgo).length;
  if (fresh >= half && !(ours.modified_on && ours.modified_on >= yearAgo)) {
    gaps.push({ code: "not_fresh", text: `${share(fresh, n)} show an update in the last 12 months; yours ${ours.modified_on ? `was last updated ${ours.modified_on}` : "shows no update date"}.` });
  }
  return gaps;
}

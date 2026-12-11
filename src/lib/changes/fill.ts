// A page change can be written for one language only. Pure functions (runner-safe, unit-tested):
//
// * Title, description and H1 left empty keep what that page shows now: the title and description are filled in from
//   the page inventory (the website needs an entry for both languages), and an empty H1 is left out, so that page
//   keeps its H1.
// * Page copy (intro, sections, FAQs) must change on the English and the Arabic page together (the website's rule), so
//   a part written in one language only is translated into the other (translate-copy.ts) before the change is saved,
//   and a person checks it before submitting it for approval.
import type { BodyFaq, BodySection, MetaText } from "./meta";

type Lang = "en" | "ar";
export interface PageNow { title: string | null; meta_description: string | null }

const blank = (s: string | undefined) => !(s ?? "").trim();
const other = (l: Lang): Lang => (l === "en" ? "ar" : "en");

/** Fills empty titles and descriptions from the page's current values and drops an empty H1. Returns what was kept. */
export function keepEmptyFields(proposed: { en: MetaText; ar: MetaText }, now: { en: PageNow; ar: PageNow }):
  { en: MetaText; ar: MetaText; kept: string[] } {
  const kept: string[] = [];
  const fill = (l: Lang): MetaText => {
    const t = { ...proposed[l] }, name = l === "en" ? "English" : "Arabic";
    if (blank(t.title)) { t.title = now[l].title ?? ""; kept.push(`${name} title`); }
    if (blank(t.description)) { t.description = now[l].meta_description ?? ""; kept.push(`${name} description`); }
    if (t.h1 !== undefined && blank(t.h1)) { delete t.h1; kept.push(`${name} H1`); }
    return t;
  };
  return { en: fill("en"), ar: fill("ar"), kept };
}

/** Page copy written in one language and left empty in the other, to translate into `to`. */
export interface MissingCopy {
  to: Lang;
  intro?: string[];
  sections: { index: number; heading: string; paragraphs: string[] }[];
  faqs: { index: number; question: string; answer: string }[];
}

// A section with no paragraphs (an AI draft's heading with only a brief) or an FAQ with no answer counts as not written.
const emptySection = (s: BodySection | undefined) => !s || s.paragraphs.every((p) => blank(p));
const emptyFaq = (f: BodyFaq | undefined) => !f || blank(f.answer);
const emptyIntro = (i: string[] | undefined) => !i || i.every((p) => blank(p));

/** What each language is missing (only parts that are ticked, written on one side and not on the other). */
export function missingCopy(p: { en: MetaText; ar: MetaText }): MissingCopy[] {
  const out: MissingCopy[] = [];
  for (const to of ["ar", "en"] as const) {
    const from = other(to), src = p[from], dst = p[to];
    const m: MissingCopy = { to, sections: [], faqs: [] };
    if (src.intro !== undefined && dst.intro !== undefined && !emptyIntro(src.intro) && emptyIntro(dst.intro)) m.intro = src.intro;
    (src.sections ?? []).forEach((s, i) => {
      if (!emptySection(s) && !blank(s.heading) && dst.sections && emptySection(dst.sections[i])) m.sections.push({ index: i, heading: s.heading, paragraphs: s.paragraphs });
    });
    (src.faqs ?? []).forEach((f, i) => {
      if (!emptyFaq(f) && !blank(f.question) && dst.faqs && emptyFaq(dst.faqs[i])) m.faqs.push({ index: i, question: f.question, answer: f.answer });
    });
    if (m.intro || m.sections.length || m.faqs.length) out.push(m);
  }
  return out;
}

export interface TranslatedCopy { intro?: string[]; sections: BodySection[]; faqs: BodyFaq[] }

/** Puts translated page copy into the empty places it was written for. */
export function withTranslation(p: { en: MetaText; ar: MetaText }, m: MissingCopy, t: TranslatedCopy): { en: MetaText; ar: MetaText } {
  const dst: MetaText = { ...p[m.to] };
  if (m.intro && t.intro) dst.intro = t.intro;
  if (m.sections.length) {
    const sections = [...(dst.sections ?? [])];
    m.sections.forEach((s, i) => { if (t.sections[i]) sections[s.index] = t.sections[i]; });
    dst.sections = sections;
  }
  if (m.faqs.length) {
    const faqs = [...(dst.faqs ?? [])];
    m.faqs.forEach((f, i) => { if (t.faqs[i]) faqs[f.index] = t.faqs[i]; });
    dst.faqs = faqs;
  }
  return { ...p, [m.to]: dst };
}

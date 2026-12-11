// The page-change form (approval center): starting values from an AI draft or an existing change request, and the
// submitted fields read back into English + Arabic MetaText. Pure functions (unit-tested).
import { BODY_PAGE_TYPES, FAQS_MAX, SECTIONS_MAX, type MetaText } from "./meta";

export interface FormSection { heading: string; body: string; brief?: string }
export interface FormFaq { question: string; answer: string }
export interface FormLang { title: string; description: string; h1: string; intro: string; sections: FormSection[]; faqs: FormFaq[] }
export interface ChangeFormValues {
  en: FormLang; ar: FormLang;
  /** Which optional parts are ticked. Sections and FAQs are ticked per slot (the English and Arabic slot together). */
  include: { h1: boolean; intro: boolean; sections: boolean[]; faqs: boolean[] };
  /** Body copy can change on service and sub-service pages only (the website's rule). */
  bodyAllowed: boolean;
}

/** An AI draft's language block, as stored in content_drafts. */
export interface DraftLang {
  title: string; meta_description: string; h1: string; intro: string;
  sections: { heading: string; summary: string; paragraphs?: string[] }[];
  faqs: { question: string; answer: string }[];
}

/** Most slots the form shows (more than the website takes, so a draft's extra item can be swapped in). */
const MAX_SLOTS = 8;
const FIELD_MAX = 6000;

export const bodyAllowedFor = (pageType: string | null | undefined) => (BODY_PAGE_TYPES as readonly string[]).includes(pageType ?? "");

const paragraphs = (text: string) => text.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
const joinParas = (ps: string[] | undefined) => (ps ?? []).join("\n\n");

/** Same number of section and FAQ slots in both languages, at least one of each where body copy is allowed. */
function pad(v: ChangeFormValues): ChangeFormValues {
  const n = (a: unknown[], b: unknown[]) => Math.min(MAX_SLOTS, Math.max(a.length, b.length, v.bodyAllowed ? 1 : 0));
  const ns = n(v.en.sections, v.ar.sections), nf = n(v.en.faqs, v.ar.faqs);
  const sections = (s: FormSection[]) => Array.from({ length: ns }, (_, i) => s[i] ?? { heading: "", body: "" });
  const faqs = (f: FormFaq[]) => Array.from({ length: nf }, (_, i) => f[i] ?? { question: "", answer: "" });
  return {
    ...v,
    en: { ...v.en, sections: sections(v.en.sections), faqs: faqs(v.en.faqs) },
    ar: { ...v.ar, sections: sections(v.ar.sections), faqs: faqs(v.ar.faqs) },
    include: {
      h1: v.include.h1, intro: v.bodyAllowed && v.include.intro,
      sections: Array.from({ length: ns }, (_, i) => v.bodyAllowed && !!v.include.sections[i]),
      faqs: Array.from({ length: nf }, (_, i) => v.bodyAllowed && !!v.include.faqs[i]),
    },
  };
}

/** What the pages show now: nothing optional ticked. */
export function formFromPages(en: { title: string | null; meta_description: string | null; h1: string | null },
  ar: { title: string | null; meta_description: string | null; h1: string | null }, bodyAllowed: boolean): ChangeFormValues {
  const lang = (p: typeof en): FormLang => ({ title: p.title ?? "", description: p.meta_description ?? "", h1: p.h1 ?? "", intro: "", sections: [], faqs: [] });
  return pad({ en: lang(en), ar: lang(ar), include: { h1: false, intro: false, sections: [], faqs: [] }, bodyAllowed });
}

/**
 * Starting values from an AI draft: everything the draft suggests is ticked, except sections that have no finished
 * copy yet (their brief is shown instead), and only as many sections and FAQs as the website takes.
 */
export function formFromDraft(en: DraftLang, ar: DraftLang, bodyAllowed: boolean): ChangeFormValues {
  const lang = (d: DraftLang): FormLang => ({
    title: d.title, description: d.meta_description, h1: d.h1, intro: d.intro ?? "",
    sections: (d.sections ?? []).map((s) => ({ heading: s.heading, body: joinParas(s.paragraphs), brief: s.summary })),
    faqs: (d.faqs ?? []).map((f) => ({ question: f.question, answer: f.answer })),
  });
  const E = lang(en), A = lang(ar);
  // a part written in one language is ticked too: saving translates it into the other
  const written = (i: number) => !!E.sections[i]?.body || !!A.sections[i]?.body;
  let taken = 0;
  const sections = Array.from({ length: Math.max(E.sections.length, A.sections.length) }, (_, i) => written(i) && taken++ < SECTIONS_MAX);
  const faqs = Array.from({ length: Math.max(E.faqs.length, A.faqs.length) }, (_, i) => i < FAQS_MAX && (!!E.faqs[i] || !!A.faqs[i]));
  return pad({ en: E, ar: A, include: { h1: !!(E.h1 || A.h1), intro: !!(E.intro || A.intro), sections, faqs }, bodyAllowed });
}

/** Values for editing a draft change request: what it proposes, ticked. */
export function formFromChange(en: MetaText, ar: MetaText, bodyAllowed: boolean, h1Now: { en: string; ar: string }): ChangeFormValues {
  const lang = (t: MetaText, h1: string): FormLang => ({
    title: t.title, description: t.description, h1: t.h1 ?? h1, intro: joinParas(t.intro),
    sections: (t.sections ?? []).map((s) => ({ heading: s.heading, body: joinParas(s.paragraphs) })),
    faqs: (t.faqs ?? []).map((f) => ({ ...f })),
  });
  return pad({
    en: lang(en, h1Now.en), ar: lang(ar, h1Now.ar), bodyAllowed: bodyAllowed || [en, ar].some((t) => t.intro || t.sections || t.faqs),
    include: {
      h1: en.h1 !== undefined, intro: en.intro !== undefined,
      sections: (en.sections ?? []).map(() => true), faqs: (en.faqs ?? []).map(() => true),
    },
  });
}

/** Parts of the ticked copy that still have a [placeholder] or "..." (shown above the form). */
export function unfilledParts(v: ChangeFormValues): string[] {
  const open = (s: string) => /\[[^\]]*\]|\.\.\.|…/.test(s);
  const out: string[] = [];
  for (const [k, label] of [["en", "English"], ["ar", "Arabic"]] as const) {
    const l = v[k];
    if (open(l.title) || open(l.description) || (v.include.h1 && open(l.h1))) out.push(`${label} title, description or H1`);
    if (v.include.intro && open(l.intro)) out.push(`${label} intro`);
    l.sections.forEach((s, i) => { if (v.include.sections[i] && (open(s.heading) || open(s.body))) out.push(`${label} section ${i + 1}`); });
    l.faqs.forEach((f, i) => { if (v.include.faqs[i] && (open(f.question) || open(f.answer))) out.push(`${label} FAQ ${i + 1}`); });
  }
  return out;
}

/** The ticked parts of the submitted form, for both languages. Unticked parts are left out (the page keeps them). */
export function readChangeForm(fd: FormData): { en: MetaText; ar: MetaText } | { error: string } {
  const get = (name: string) => { const v = fd.get(name); return typeof v === "string" ? v : ""; };
  const on = (name: string) => fd.get(name) === "on";
  for (const [name, value] of fd.entries()) {
    if (typeof value === "string" && value.length > FIELD_MAX) return { error: `A field is too long (${name}, ${value.length} characters).` };
  }
  const slots = (prefix: string) => { let n = 0; while (n < MAX_SLOTS && fd.has(`en_${prefix}_${n}`)) n++; return n; };
  const lang = (k: "en" | "ar"): MetaText => {
    const sections = Array.from({ length: slots("section_heading") }, (_, i) => i)
      .filter((i) => on(`include_section_${i}`))
      .map((i) => ({ heading: get(`${k}_section_heading_${i}`).trim(), paragraphs: paragraphs(get(`${k}_section_body_${i}`)) }));
    const faqs = Array.from({ length: slots("faq_question") }, (_, i) => i)
      .filter((i) => on(`include_faq_${i}`))
      .map((i) => ({ question: get(`${k}_faq_question_${i}`).trim(), answer: get(`${k}_faq_answer_${i}`).replace(/\s+/g, " ").trim() }));
    return {
      title: get(`${k}_title`), description: get(`${k}_description`),
      ...(on("include_h1") ? { h1: get(`${k}_h1`) } : {}),
      ...(on("include_intro") ? { intro: paragraphs(get(`${k}_intro`)) } : {}),
      ...(sections.length ? { sections } : {}),
      ...(faqs.length ? { faqs } : {}),
    };
  };
  return { en: lang("en"), ar: lang("ar") };
}

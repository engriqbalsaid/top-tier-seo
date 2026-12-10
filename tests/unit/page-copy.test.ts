import { describe, expect, it } from "vitest";
import { finalCopyPrompt } from "@/lib/ai/drafts";
import { formFromChange, formFromDraft, formFromPages, readChangeForm, unfilledParts, type DraftLang } from "@/lib/changes/form";
import { applyOverrides, checkLive, metaProblems, parseOverrides, pullRequestText, repeatedSentences, type MetaChange, type MetaText } from "@/lib/changes/meta";

const EN_T = "Villa Maintenance Dubai | Annual Contracts", EN_D = "Villa maintenance in Dubai: AC, plumbing, electrical and painting under one annual contract, with same-day visits.";
const AR_T = "صيانة الفلل في دبي | عقود سنوية", AR_D = "صيانة الفلل في دبي: المكيفات والسباكة والكهرباء والدهان ضمن عقد سنوي واحد مع زيارات في نفس اليوم.";
const EN_P = "Our villa maintenance team covers AC servicing, plumbing repairs, electrical checks and repainting for homes across Dubai.";
const EN_P2 = "Annual contracts include scheduled visits for every system in the villa, so small faults are found before they become costly repairs.";
const AR_P = "يغطي فريق صيانة الفلل لدينا خدمة المكيفات وإصلاح السباكة وفحص الكهرباء وإعادة الطلاء للمنازل في جميع أنحاء دبي.";
const AR_P2 = "تشمل العقود السنوية زيارات مجدولة لكل أنظمة الفيلا حتى تُكتشف الأعطال الصغيرة قبل أن تتحول إلى إصلاحات مكلفة.";
const EN_BODY: Partial<MetaText> = {
  intro: [EN_P],
  sections: [{ heading: "What an annual contract covers", paragraphs: [EN_P2] }],
  faqs: [{ question: "How often do you visit the villa?", answer: "Scheduled visits follow the plan you choose, with call-outs for urgent faults." }],
};
const AR_BODY: Partial<MetaText> = {
  intro: [AR_P],
  sections: [{ heading: "ما يشمله العقد السنوي", paragraphs: [AR_P2] }],
  faqs: [{ question: "كم مرة تزورون الفيلا؟", answer: "تتم الزيارات المجدولة حسب الخطة التي تختارها مع زيارات طارئة عند الأعطال العاجلة." }],
};
const change = (locale: "en" | "ar", body: Partial<MetaText> = {}, page_type = "service"): MetaChange => ({
  page_id: locale, path: locale === "en" ? "/services/villa-maintenance-dubai" : "/ar/صيانة-الفلل/خدمات", url: `https://x/${locale}`, locale, page_type,
  current: { title: locale === "en" ? EN_T : AR_T, description: locale === "en" ? EN_D : AR_D },
  proposed: { title: locale === "en" ? EN_T : AR_T, description: locale === "en" ? EN_D : AR_D, ...body },
});
const pair = (en: Partial<MetaText> = EN_BODY, ar: Partial<MetaText> = AR_BODY, type = "service") => [change("en", en, type), change("ar", ar, type)];

describe("page copy in change requests: validation", () => {
  it("accepts complete English and Arabic copy, even when the title and description stay the same", () => {
    expect(metaProblems(pair())).toEqual([]);
    expect(metaProblems(pair(EN_BODY, AR_BODY, "sub_service"))).toEqual([]);
  });

  it("only allows page copy on service and sub-service pages", () => {
    expect(metaProblems(pair(EN_BODY, AR_BODY, "service_area"))).toContain("English: body copy (intro, sections, FAQs) can only be changed on service and sub-service pages.");
    const unknownType = change("en", EN_BODY);
    delete unknownType.page_type;   // a change saved before page types were recorded
    expect(metaProblems([unknownType, change("ar", AR_BODY)]).join(" ")).toMatch(/only be changed on service/);
  });

  it("blocks unfilled [placeholders] and ...", () => {
    const en = { ...EN_BODY, intro: [`${EN_P} Visits start from [price from AED ...].`] };
    expect(metaProblems(pair(en)).join(" ")).toMatch(/English intro paragraph 1 still has a \[placeholder\]/);
    const faq = { ...EN_BODY, faqs: [{ question: "How quickly can you come out…?", answer: "Usually the same day for urgent faults across Dubai." }] };
    expect(metaProblems(pair(faq)).join(" ")).toMatch(/FAQ 1 question still has a \[placeholder\]/);
    const title = change("en", EN_BODY);
    title.proposed.title = "Villa Maintenance from [price]";
    expect(metaProblems([title, change("ar", AR_BODY)]).join(" ")).toMatch(/English title, description or H1 still has a \[placeholder\]/);
  });

  it("checks lengths, Arabic text, question marks and duplicates", () => {
    expect(metaProblems(pair({ ...EN_BODY, intro: ["Too short."] })).join(" ")).toMatch(/English intro paragraph 1 must be 80-1200 characters \(now 10\)/);
    expect(metaProblems(pair(EN_BODY, { ...AR_BODY, intro: [EN_P] }))).toContain("Arabic intro paragraph 1 must be written in Arabic.");
    expect(metaProblems(pair({ ...EN_BODY, faqs: [{ question: "How often do you visit the villa", answer: EN_BODY.faqs![0].answer }] })))
      .toContain("English FAQ 1 question must end with a question mark.");
    const twice = { ...EN_BODY, sections: [EN_BODY.sections![0], { heading: "What an annual contract covers!", paragraphs: [EN_P] }] };
    expect(metaProblems(pair(twice, { ...AR_BODY, sections: [AR_BODY.sections![0], { heading: "قسم آخر مختلف", paragraphs: [AR_P] }] })))
      .toContain("English section headings must be different.");
    const five = { ...EN_BODY, sections: Array.from({ length: 5 }, (_, i) => ({ heading: `Section number ${i}`, paragraphs: [EN_P2] })) };
    expect(metaProblems(pair(five, { ...AR_BODY, sections: Array.from({ length: 5 }, (_, i) => ({ heading: `قسم رقم ${i}`, paragraphs: [AR_P2] })) })))
      .toContain("English: add 1-4 sections (now 5).");
  });

  it("needs the same parts, and the same number of sections and FAQs, in both languages", () => {
    expect(metaProblems(pair(EN_BODY, { ...AR_BODY, intro: undefined }))).toContain("The intro must change on the English and the Arabic page together.");
    expect(metaProblems(pair(EN_BODY, { ...AR_BODY, faqs: [...AR_BODY.faqs!, { question: "هل تعملون في عطلة نهاية الأسبوع؟", answer: "نعم، نعمل طوال أيام الأسبوع في جميع مناطق دبي للأعطال العاجلة." }] })))
      .toContain("The English and Arabic pages need the same number of FAQs.");
  });
});

describe("page copy in seo-overrides.json", () => {
  it("writes the copy and keeps it when a later change only sets the title", () => {
    const first = parseOverrides(applyOverrides(null, pair(), "r1"));
    expect(first["/services/villa-maintenance-dubai"]).toEqual({ title: EN_T, description: EN_D, ...EN_BODY, ref: "r1" });
    const later = pair({}, {});
    later[0].proposed.title = "Villa Maintenance in Dubai | Contracts";
    const second = parseOverrides(applyOverrides(JSON.stringify(first), later, "r2"));
    expect(second["/services/villa-maintenance-dubai"]).toEqual({ title: "Villa Maintenance in Dubai | Contracts", description: EN_D, ...EN_BODY, ref: "r2" });
    expect(second["/ar/صيانة-الفلل/خدمات"].faqs).toEqual(AR_BODY.faqs);
  });

  it("trims text and drops empty paragraphs", () => {
    const t = parseOverrides(applyOverrides(null, pair({ ...EN_BODY, intro: [`  ${EN_P}  `, " "] }), "r"));
    expect(t["/services/villa-maintenance-dubai"].intro).toEqual([EN_P]);
  });

  it("finds a sentence that another page already uses", () => {
    const table = parseOverrides(applyOverrides(JSON.stringify({ "/services/ac": { title: "AC repair in Dubai", intro: [EN_P] } }), pair(), "r"));
    expect(repeatedSentences(table, ["/services/villa-maintenance-dubai", "/ar/صيانة-الفلل/خدمات"]))
      .toEqual([expect.stringMatching(/^\/services\/villa-maintenance-dubai repeats a sentence from \/services\/ac/)]);
    expect(repeatedSentences(parseOverrides(applyOverrides(null, pair(), "r")), ["/services/villa-maintenance-dubai"])).toEqual([]);
  });
});

describe("page copy in the pull request and the live check", () => {
  it("names the page copy in the pull request", () => {
    const pr = pullRequestText({ id: "abcdef12-0000", title: "t", reason: "", changes: pair() });
    expect(pr.title).toBe("SEO: title, description and page copy for /services/villa-maintenance-dubai");
    expect(pr.body).toContain("| EN | New section 1 | – | **What an annual contract covers** (1 paragraph) |");
    expect(pr.body).toContain("| AR | New FAQ 1 | – | كم مرة تزورون الفيلا؟ |");
    expect(pr.body).toContain("new FAQs go before its own FAQs");
  });

  it("checks that the intro, section headings and FAQ questions are live", () => {
    const html = (body: string) => `<html><head><title>${EN_T} | Top Tier</title><meta name="description" content="${EN_D}">
      <script type="application/ld+json">{"name":"How often do you visit the villa?"}</script></head><body><h1>Villa</h1>${body}</body></html>`;
    const c = change("en", EN_BODY);
    expect(checkLive(html(`<p>${EN_P}</p><h2>What an annual contract covers</h2><details><summary>How often do you visit the villa?</summary></details>`), c))
      .toMatchObject({ ok: true, missing: [] });
    // the FAQ only in JSON-LD does not count as visible
    expect(checkLive(html(`<p>${EN_P.replace("Dubai", "**Dubai**")}</p><h2>What an annual contract covers</h2>`), c))
      .toMatchObject({ ok: false, missing: ['FAQ "How often do you visit the villa?"'] });
    expect(checkLive(html(""), change("en")).missing).toBeUndefined();
  });
});

describe("page change form", () => {
  const draft = (lang: "en" | "ar"): DraftLang => ({
    title: lang === "en" ? EN_T : AR_T, meta_description: lang === "en" ? EN_D : AR_D, h1: lang === "en" ? "Villa Maintenance in Dubai" : "صيانة الفلل في دبي",
    intro: lang === "en" ? EN_P : AR_P,
    sections: [
      { heading: "With copy", summary: "brief", paragraphs: [lang === "en" ? EN_P2 : AR_P2] },
      { heading: "Brief only", summary: "Explain the response times" },
    ],
    faqs: (lang === "en" ? EN_BODY : AR_BODY).faqs!,
  });

  it("starts from the draft, ticking only sections that have finished copy", () => {
    const v = formFromDraft(draft("en"), draft("ar"), true);
    expect(v.include).toEqual({ h1: true, intro: true, sections: [true, false], faqs: [true] });
    expect(v.en.sections[1]).toEqual({ heading: "Brief only", body: "", brief: "Explain the response times" });
    expect(formFromDraft(draft("en"), draft("ar"), false).include).toEqual({ h1: true, intro: false, sections: [false, false], faqs: [false] });
  });

  it("gives empty slots for writing copy by hand, and none where page copy is not allowed", () => {
    const page = { title: EN_T, meta_description: EN_D, h1: "Villa" };
    expect(formFromPages(page, page, true).en.sections).toEqual([{ heading: "", body: "" }]);
    expect(formFromPages(page, page, false).en.faqs).toEqual([]);
  });

  it("lists ticked parts that still have placeholders", () => {
    const v = formFromDraft({ ...draft("en"), faqs: [{ question: "How fast?", answer: "Within [time]." }] }, draft("ar"), true);
    expect(unfilledParts(v)).toEqual(["English FAQ 1"]);
    v.include.faqs[0] = false;
    expect(unfilledParts(v)).toEqual([]);
  });

  it("reads only the ticked parts back, with paragraphs split on blank lines", () => {
    const fd = new FormData();
    const set = (o: Record<string, string>) => Object.entries(o).forEach(([k, v]) => fd.set(k, v));
    set({ en_title: EN_T, en_description: EN_D, ar_title: AR_T, ar_description: AR_D, en_h1: "Villa Maintenance in Dubai", ar_h1: "صيانة الفلل",
      include_intro: "on", en_intro: `${EN_P}\nsame paragraph\n\n${EN_P2}`, ar_intro: AR_P,
      en_section_heading_0: "A", en_section_body_0: EN_P2, ar_section_heading_0: "ب", ar_section_body_0: AR_P2,
      include_section_1: "on", en_section_heading_1: "Second", en_section_body_1: EN_P, ar_section_heading_1: "الثاني", ar_section_body_1: AR_P,
      en_faq_question_0: "Q?", en_faq_answer_0: "A", ar_faq_question_0: "س؟", ar_faq_answer_0: "ج" });
    const r = readChangeForm(fd);
    expect(r).toEqual({
      en: { title: EN_T, description: EN_D, intro: [`${EN_P} same paragraph`, EN_P2], sections: [{ heading: "Second", paragraphs: [EN_P] }] },
      ar: { title: AR_T, description: AR_D, intro: [AR_P], sections: [{ heading: "الثاني", paragraphs: [AR_P] }] },
    });
    fd.set("en_intro", "x".repeat(7000));
    expect(readChangeForm(fd)).toEqual({ error: "A field is too long (en_intro, 7000 characters)." });
  });

  it("edits a change with its H1 and copy ticked", () => {
    const v = formFromChange({ title: EN_T, description: EN_D, h1: "Villa", ...EN_BODY }, { title: AR_T, description: AR_D, h1: "فلل", ...AR_BODY }, true, { en: "", ar: "" });
    expect(v.include).toEqual({ h1: true, intro: true, sections: [true], faqs: [true] });
    expect(formFromChange({ title: EN_T, description: EN_D }, { title: AR_T, description: AR_D }, false, { en: "Now", ar: "الآن" }))
      .toMatchObject({ en: { h1: "Now" }, include: { h1: false } });
  });
});

describe("final copy prompt", () => {
  it("lists every section brief and the page text", () => {
    const p = finalCopyPrompt({ path: "/services/x", en: { sections: [{ heading: "Response times", summary: "How fast we come" }] },
      ar: { sections: [{ heading: "أوقات الاستجابة", summary: "مدى سرعة وصولنا" }] }, enText: "English page", arText: "" });
    expect(p).toContain("1. Response times\n   Brief: How fast we come");
    expect(p).toContain("<arabic_page_text>\n(not available)\n</arabic_page_text>");
  });
});

import type Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { keepEmptyFields, missingCopy, withTranslation } from "@/lib/changes/fill";
import { readChangeForm } from "@/lib/changes/form";
import { metaProblems, type MetaChange, type MetaText } from "@/lib/changes/meta";
import { translateCopy, translatePrompt } from "@/lib/ai/translate-copy";

const EN_INTRO = "Top Tier Technical Services provides industrial painting in Dubai for warehouses, workshops and factory buildings, with rust treated first.";
const AR_INTRO = "تقدم توب تير للخدمات الفنية خدمات الدهان الصناعي في دبي للمستودعات والورش ومباني المصانع، مع معالجة الصدأ أولاً قبل الدهان.";
const NOW = {
  en: { title: "Industrial Painting Services in Dubai | Top Tier", meta_description: "Industrial painting services in Dubai for warehouses and steel structures." },
  ar: { title: "خدمات الدهان الصناعي في دبي | توب تير", meta_description: "خدمات الدهان الصناعي في دبي للمستودعات والهياكل الحديدية مع معالجة الصدأ." },
};

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ en_title: "", en_description: "", ar_title: "", ar_description: "", ...fields })) fd.set(k, v);
  const r = readChangeForm(fd);
  if ("error" in r) throw new Error(r.error);
  return r;
}

describe("a change written for one language", () => {
  it("keeps the other page's title and description, and leaves out an empty H1", () => {
    const written = form({ en_title: "Industrial Painting Dubai | Warehouses & Steel", en_description: "Industrial painting in Dubai for warehouses, workshops and steel, with rust treated first. Free quote on WhatsApp.",
      include_h1: "on", en_h1: "Industrial Painting Services in Dubai", ar_h1: "" });
    const { en, ar, kept } = keepEmptyFields(written, NOW);
    expect(kept).toEqual(["Arabic title", "Arabic description", "Arabic H1"]);
    expect(ar).toEqual({ title: NOW.ar.title, description: NOW.ar.meta_description });
    expect(en.h1).toBe("Industrial Painting Services in Dubai");

    const change = (locale: "en" | "ar", proposed: MetaText): MetaChange => ({ page_id: locale, path: `/${locale}`, url: `https://x/${locale}`, locale,
      current: { title: NOW[locale].title, description: NOW[locale].meta_description, ...(proposed.h1 !== undefined ? { h1: "Old heading" } : {}) }, proposed });
    expect(metaProblems([change("en", en), change("ar", ar)])).toEqual([]);
    // nothing written at all is still refused
    const none = keepEmptyFields(form({}), NOW);
    expect(metaProblems([change("en", none.en), change("ar", none.ar)])).toEqual(["Nothing changes: write the new English or Arabic text."]);
  });

  it("finds page copy written in one language only, and puts the translation in its place", () => {
    const written = form({ en_title: "x", include_intro: "on", en_intro: EN_INTRO, ar_intro: "",
      en_section_heading_0: "Rust treatment first", en_section_body_0: "We remove rust and prime steel before painting.", ar_section_heading_0: "عنوان", ar_section_body_0: "",
      include_section_0: "on",
      en_faq_question_0: "", en_faq_answer_0: "", ar_faq_question_0: "هل تعملون في عطلة نهاية الأسبوع؟", ar_faq_answer_0: "نعم، نعمل في عطلة نهاية الأسبوع حسب الحاجة.", include_faq_0: "on" });
    const missing = missingCopy(written);
    expect(missing).toEqual([
      { to: "ar", intro: [EN_INTRO], sections: [{ index: 0, heading: "Rust treatment first", paragraphs: ["We remove rust and prime steel before painting."] }], faqs: [] },
      { to: "en", sections: [], faqs: [{ index: 0, question: "هل تعملون في عطلة نهاية الأسبوع؟", answer: "نعم، نعمل في عطلة نهاية الأسبوع حسب الحاجة." }] },
    ]);
    const filled = withTranslation(written, missing[0], { intro: [AR_INTRO], sections: [{ heading: "معالجة الصدأ أولاً", paragraphs: ["نزيل الصدأ ونضع البرايمر."] }], faqs: [] });
    expect(filled.ar.intro).toEqual([AR_INTRO]);
    expect(filled.ar.sections).toEqual([{ heading: "معالجة الصدأ أولاً", paragraphs: ["نزيل الصدأ ونضع البرايمر."] }]);
    expect(filled.en).toBe(written.en);
    expect(missingCopy(filled).map((m) => m.to)).toEqual(["en"]);
    // unticked parts and parts written in both languages are left alone
    expect(missingCopy(form({ en_intro: EN_INTRO }))).toEqual([]);
    expect(missingCopy(form({ include_intro: "on", en_intro: EN_INTRO, ar_intro: AR_INTRO }))).toEqual([]);
  });

  it("translates with Claude, records the cost and checks the shape", async () => {
    const m = { to: "ar" as const, intro: [EN_INTRO], sections: [], faqs: [] };
    expect(translatePrompt("/services/industrial-painting-dubai", m)).toContain("Translate from English into Arabic.");
    const requests: Record<string, unknown>[] = [];
    const client = (parsed: unknown) => ({ beta: { messages: { parse: async (req: Record<string, unknown>) => {
      requests.push(req);
      return { model: "claude-opus-5-5", usage: { input_tokens: 500, output_tokens: 300 }, stop_reason: "end_turn", parsed_output: parsed };
    } } } }) as unknown as Anthropic;
    const db = { rpc: async () => ({ data: { spent_usd: 1, budget_usd: 100 }, error: null }) } as unknown as SupabaseClient;
    const usage: unknown[] = [];
    const admin = { rpc: async (fn: string, args: unknown) => { usage.push({ fn, args }); return { error: null }; } } as unknown as SupabaseClient;

    const ok = await translateCopy(client({ intro: [` ${AR_INTRO} `], sections: [], faqs: [] }), db, admin, "/p", m);
    expect(ok.copy).toEqual({ intro: [AR_INTRO], sections: [], faqs: [] });
    expect(requests[0]).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default" });
    expect(usage).toEqual([expect.objectContaining({ fn: "record_api_usage", args: expect.objectContaining({ p_operation: "change_translation" }) })]);

    await expect(translateCopy(client({ intro: [AR_INTRO, AR_INTRO], sections: [], faqs: [] }), db, admin, "/p", m)).rejects.toThrow(/did not match the intro/);
    const broke = { rpc: async () => ({ data: { spent_usd: 100, budget_usd: 100 }, error: null }) } as unknown as SupabaseClient;
    await expect(translateCopy(client({ intro: [AR_INTRO], sections: [], faqs: [] }), broke, admin, "/p", m)).rejects.toThrow(/budget/);
  });
});

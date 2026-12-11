// Translates page copy written in one language into the other, so a page change can be written for one language
// (src/lib/changes/fill.ts). The result goes into the draft change request; a person checks it before submitting it
// for approval. Nothing is published from here.
import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { MissingCopy, TranslatedCopy } from "@/lib/changes/fill";
import { assertBudget, costOf, FALLBACK_BETA, MODEL, recordAiUsage, totalTokens } from "./claude";
import { TRANSLATE_COPY_SYSTEM } from "./prompts";

export const TranslationSchema = z.object({
  intro: z.array(z.string()).describe("The intro paragraphs translated, same number; empty when no intro was given"),
  sections: z.array(z.object({ heading: z.string(), paragraphs: z.array(z.string()) })).describe("Same number and order as given"),
  faqs: z.array(z.object({ question: z.string(), answer: z.string() })).describe("Same number and order as given"),
});

const NAME = { en: "English", ar: "Arabic" } as const;

export function translatePrompt(path: string, m: MissingCopy): string {
  const from = m.to === "ar" ? "en" : "ar";
  return [
    `Page: ${path}`,
    `Translate from ${NAME[from]} into ${NAME[m.to]}.`,
    "",
    "<copy>",
    JSON.stringify({
      intro: m.intro ?? [],
      sections: m.sections.map((s) => ({ heading: s.heading, paragraphs: s.paragraphs })),
      faqs: m.faqs.map((f) => ({ question: f.question, answer: f.answer })),
    }, null, 1),
    "</copy>",
  ].join("\n");
}

/** Checks the translation has the same shape as what was asked for. */
export function translationProblem(m: MissingCopy, t: z.infer<typeof TranslationSchema>): string | null {
  if ((m.intro?.length ?? 0) !== t.intro.length) return "the intro";
  if (t.sections.length !== m.sections.length || t.sections.some((s, i) => s.paragraphs.length !== m.sections[i].paragraphs.length)) return "the sections";
  if (t.faqs.length !== m.faqs.length) return "the FAQs";
  return null;
}

export async function translateCopy(client: Anthropic, db: SupabaseClient, admin: SupabaseClient, path: string, m: MissingCopy):
  Promise<{ copy: TranslatedCopy; cost: number; model: string }> {
  await assertBudget(db);
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 8000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaZodOutputFormat(TranslationSchema) },
    system: TRANSLATE_COPY_SYSTEM,
    messages: [{ role: "user", content: translatePrompt(path, m) }],
  });
  const cost = costOf(response.model, response.usage);
  await recordAiUsage(admin, "change_translation", totalTokens(response.usage), cost);
  if (response.stop_reason === "refusal") throw new Error("Claude declined to translate this copy.");
  if (response.stop_reason === "max_tokens" || !response.parsed_output) throw new Error("The translation was incomplete; please try again.");
  const t = response.parsed_output;
  const bad = translationProblem(m, t);
  if (bad) throw new Error(`The translation did not match ${bad}; please try again.`);
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  return {
    copy: {
      ...(m.intro ? { intro: t.intro.map(clean) } : {}),
      sections: t.sections.map((s) => ({ heading: clean(s.heading), paragraphs: s.paragraphs.map(clean) })),
      faqs: t.faqs.map((f) => ({ question: clean(f.question), answer: clean(f.answer) })),
    },
    cost, model: response.model,
  };
}

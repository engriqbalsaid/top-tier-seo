// "Why do they outrank us?": Claude compares our ranking page with the pages above it for one keyword and returns
// specific suggestions (structured output). Saved as recommendations; nothing changes on the website from here.
import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { assertBudget, costOf, FALLBACK_BETA, MODEL, recordAiUsage, totalTokens } from "./claude";
import { competitorSystem } from "./prompts";
import type { SiteBrief } from "./site-brief";

export const SuggestionsSchema = z.object({
  summary: z.string().describe("2-4 sentences: why the pages above rank higher, in plain English"),
  missing_topics: z.array(z.string()).describe("Topics, services or questions the pages above cover and ours does not; 0-10 short items"),
  suggestions: z.array(z.object({
    title: z.string().describe("The change to make on our page, as an instruction, under 150 characters"),
    rationale: z.string().describe("What the pages above do (name positions or domains) and why it should help, 1-3 sentences"),
    kind: z.enum(["content", "title_meta", "faq", "schema", "internal_links", "trust", "other"]),
    impact: z.number().int().min(1).max(5),
    effort: z.number().int().min(1).max(5),
  })).describe("3-8 specific changes, most impactful first"),
});
export type Suggestions = z.infer<typeof SuggestionsSchema>;

export interface ComparePageInput {
  position: number; url: string; title: string | null; meta_description: string | null; h1: string | null;
  headings: { level: number; text: string }[]; word_count: number | null; faq_count: number | null; schema_types: string[];
  text_excerpt: string | null;
}

export interface CompareInput { keyword: string; locale: "en" | "ar"; ours: ComparePageInput; above: ComparePageInput[]; gaps: string[] }

const describe = (p: ComparePageInput, excerpt: number) => [
  `Position ${p.position}: ${p.url}`,
  `Title: ${p.title ?? "(none)"}`,
  `Meta description: ${p.meta_description ?? "(none)"}`,
  `H1: ${p.h1 ?? "(none)"}`,
  `Words: ${p.word_count ?? "unknown"} · FAQs: ${p.faq_count ?? 0} · Structured data: ${p.schema_types.join(", ") || "none"}`,
  "Headings:",
  ...p.headings.slice(0, 30).map((h) => `${"  ".repeat(Math.max(0, h.level - 2))}H${h.level}: ${h.text}`),
  `<page_text>${(p.text_excerpt ?? "").slice(0, excerpt)}</page_text>`,
].join("\n");

export function comparePrompt(d: CompareInput): string {
  return [
    `Search: "${d.keyword}" (${d.locale === "ar" ? "Arabic" : "English"}, Google Dubai, desktop)`,
    "",
    "OUR PAGE",
    describe(d.ours, 4000),
    "",
    `PAGES RANKING ABOVE OURS (${d.above.length})`,
    ...d.above.flatMap((p) => [describe(p, 2500), ""]),
    "Measured gaps (rules):",
    ...(d.gaps.length ? d.gaps.map((g) => `- ${g}`) : ["- none found by the rules"]),
    "",
    "What should we change on our page to rank above them?",
  ].join("\n");
}

export async function suggestFromCompetitors(client: Anthropic, db: SupabaseClient, admin: SupabaseClient, input: CompareInput, site: SiteBrief):
  Promise<{ result: Suggestions; cost: number; model: string }> {
  await assertBudget(db);
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 8000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    output_config: { effort: "high", format: betaZodOutputFormat(SuggestionsSchema) },
    system: competitorSystem(site),
    messages: [{ role: "user", content: comparePrompt(input) }],
  });
  const cost = costOf(response.model, response.usage);
  await recordAiUsage(admin, "competitor_suggestions", totalTokens(response.usage), cost);
  if (response.stop_reason === "refusal") throw new Error("Claude declined to compare these pages.");
  if (response.stop_reason === "max_tokens" || !response.parsed_output) throw new Error("The comparison was incomplete; please try again.");
  return { result: response.parsed_output, cost, model: response.model };
}

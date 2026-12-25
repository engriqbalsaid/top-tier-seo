// AI-written improvement drafts for one page, in English and Arabic (structured output, so the fields are
// always complete and valid). Drafts are suggestions: nothing is published from here.
import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { assertBudget, costOf, FALLBACK_BETA, MODEL, recordAiUsage, totalTokens } from "./claude";
import { DRAFT_SYSTEM, FINAL_COPY_SYSTEM } from "./prompts";

const Language = z.object({
  title: z.string().describe("SEO title without the brand name, 30-54 characters (the website adds \" | Top Tier\")"),
  meta_description: z.string().describe("120-160 characters, with a call to action"),
  h1: z.string(),
  intro: z.string().describe("Opening paragraph, 60-120 words"),
  sections: z.array(z.object({ heading: z.string(), summary: z.string().describe("What the section should cover, 2-4 sentences") }))
    .describe("New or rewritten sections that cover missing queries; 2-5 items"),
  faqs: z.array(z.object({ question: z.string(), answer: z.string() })).describe("3-6 FAQs real customers ask"),
});
export const DraftSchema = z.object({
  focus_query: z.string().describe("The main search query the page should target"),
  rationale: z.string().describe("Why these changes, referring to the queries and checks (3-6 sentences, English)"),
  en: Language,
  ar: Language.describe("Arabic version, natural Modern Standard Arabic for UAE searchers"),
});
export type Draft = z.infer<typeof DraftSchema>;

export interface DraftInput {
  page: { url: string; path: string; locale: string; page_type: string; title: string | null; meta_description: string | null; h1: string | null; word_count: number | null };
  alternatePath: string | null;
  headings: { level: number; text: string }[];
  text: string;
  queries: { query: string; clicks: number; impressions: number; avg_position: number | null; in_title: boolean; in_h1: boolean; in_text: boolean }[];
  failedChecks: string[];
  /** Questions customers ask AI assistants that this page should answer but is not cited for. */
  aiQuestions?: string[];
  /** Cannibalization fix: another page should rank for this query, so this page must stop targeting it. */
  refocus?: { query: string; primaryPath: string };
  /** SEO opportunity: the search this page should win (band A: on page 1 without clicks; band B: on page 2). */
  opportunity?: { query: string; band: "A" | "B"; position: number; impressions: number; clicks: number;
    /** Band B: the page text never mentions the search, so the first section must be a new one that answers it. */
    addSection?: boolean };
  /** Pages ranking above this one for a search: measured gaps, missing topics and accepted suggestions. */
  competitors?: { query: string; position: number; above: { position: number; domain: string }[]; gaps: string[]; topics: string[]; suggestions: string[] };
}

export function draftPrompt(d: DraftInput): string {
  return [
    `Page: ${d.page.url} (${d.page.locale === "ar" ? "Arabic" : "English"} ${d.page.page_type.replace("_", " ")} page)`,
    d.alternatePath ? `Other-language version: ${d.alternatePath}` : "No other-language version is linked yet.",
    `Current title: ${d.page.title ?? "(none)"}`,
    `Current meta description: ${d.page.meta_description ?? "(none)"}`,
    `Current H1: ${d.page.h1 ?? "(none)"}`,
    `Word count: ${d.page.word_count ?? "unknown"}`,
    `Failed checks: ${d.failedChecks.join(", ") || "none"}`,
    "",
    "Searches this page appears for (last 3 months): query | clicks | impressions | position | in title | in H1 | in text",
    ...d.queries.slice(0, 30).map((q) => `${q.query} | ${q.clicks} | ${q.impressions} | ${q.avg_position ?? "-"} | ${q.in_title ? "yes" : "no"} | ${q.in_h1 ? "yes" : "no"} | ${q.in_text ? "yes" : "no"}`),
    ...(d.aiQuestions?.length ? ["", "Questions customers ask AI assistants (ChatGPT, Google AI) that this page should answer, but AI answers do not cite it yet. Make the title, description, intro and FAQs answer them directly and clearly:",
      ...d.aiQuestions.slice(0, 10).map((q) => `- ${q}`)] : []),
    ...(d.refocus ? ["", `CANNIBALIZATION FIX: this page competes with ${d.refocus.primaryPath} for the search "${d.refocus.query}". That other page is now the one that should rank for it.`,
      `Refocus this page on its own distinct topic (the other searches above that it serves best). Do NOT use "${d.refocus.query}" or a close variant as the focus of the title, H1 or meta description, and pick a different focus_query. Keep it accurate to what the page actually covers.`] : []),
    ...(d.opportunity ? ["", d.opportunity.band === "A"
      ? `PRIORITY SEARCH: "${d.opportunity.query}". The page is already on Google's first page for it (average position ${d.opportunity.position}, ${d.opportunity.impressions} impressions) but got ${d.opportunity.clicks} clicks. Make the title and meta description answer this search directly and give a clear reason to click (what is offered, where, why choose it), using the search's words naturally. Keep focus_query = "${d.opportunity.query}".`
      : `PRIORITY SEARCH: "${d.opportunity.query}". The page is on Google's second page for it (average position ${d.opportunity.position}, ${d.opportunity.impressions} impressions). Use the search's words naturally in the title, the H1 and the meta description so the page is clearly about it. Keep focus_query = "${d.opportunity.query}".`,
      ...(d.opportunity.addSection ? [`The page text does not cover "${d.opportunity.query}" yet. Make the FIRST entry in sections (English and Arabic) a new section that answers this search directly for a customer in Dubai, with a heading that uses the search's words naturally. Use only facts the page already gives; do not invent prices, guarantees, numbers or claims.`] : [])] : []),
    ...(d.competitors ? ["", `OUTRANKED: for "${d.competitors.query}" this page is #${d.competitors.position} in Google Dubai, below ${d.competitors.above.map((a) => `#${a.position} ${a.domain}`).join(", ")}.`,
      "Make this page the better answer for that search, using the comparison below. Cover the missing topics with this business's own facts; never copy the other sites. Keep focus_query = \"" + d.competitors.query + "\".",
      ...(d.competitors.gaps.length ? ["Measured gaps:", ...d.competitors.gaps.map((g) => `- ${g}`)] : []),
      ...(d.competitors.topics.length ? ["Topics the pages above cover and this page does not:", ...d.competitors.topics.map((t) => `- ${t}`)] : []),
      ...(d.competitors.suggestions.length ? ["Suggested changes:", ...d.competitors.suggestions.map((t) => `- ${t}`)] : [])] : []),
    "",
    "Headings on the page:",
    ...d.headings.slice(0, 40).map((h) => `${"  ".repeat(h.level - 2)}H${h.level}: ${h.text}`),
    "",
    "<page_text>",
    d.text.slice(0, 8000),
    "</page_text>",
    "",
    "Write the improved title, meta description, H1, intro, sections and FAQs for the English page and the Arabic page.",
  ].join("\n");
}

export async function writeDraft(client: Anthropic, db: SupabaseClient, admin: SupabaseClient, input: DraftInput): Promise<{ draft: Draft; cost: number; model: string }> {
  await assertBudget(db);
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    output_config: { effort: "high", format: betaZodOutputFormat(DraftSchema) },
    system: DRAFT_SYSTEM,
    messages: [{ role: "user", content: draftPrompt(input) }],
  });
  const cost = costOf(response.model, response.usage);
  await recordAiUsage(admin, "content_draft", totalTokens(response.usage), cost);
  if (response.stop_reason === "refusal") throw new Error("Claude declined to write this draft.");
  if (response.stop_reason === "max_tokens" || !response.parsed_output) throw new Error("The draft was incomplete; please try again.");
  return { draft: response.parsed_output, cost, model: response.model };
}

// ---------------------------------------------------------------- final copy for a draft's sections
// A draft's sections are briefs ("what the section should cover"). Before they can go on the website, Claude writes
// the finished paragraphs from the page's own facts; anything it cannot know stays as a visible [placeholder], which
// the change form will not submit until a person fills it in.

const SectionCopy = z.object({
  heading: z.string(),
  paragraphs: z.array(z.string()).describe("1-3 finished paragraphs, 40-150 words each, plain text"),
});
export const FinalCopySchema = z.object({
  en: z.array(SectionCopy).describe("English sections, same order and number as the draft's English sections"),
  ar: z.array(SectionCopy).describe("Arabic sections, same order and number as the draft's Arabic sections"),
});
export type FinalCopy = z.infer<typeof FinalCopySchema>;

export interface FinalCopyInput {
  path: string;
  en: { sections: { heading: string; summary: string }[] };
  ar: { sections: { heading: string; summary: string }[] };
  enText: string;
  arText: string;
}

export function finalCopyPrompt(d: FinalCopyInput): string {
  const list = (s: { heading: string; summary: string }[]) => s.map((x, i) => `${i + 1}. ${x.heading}\n   Brief: ${x.summary}`);
  return [
    `Page: ${d.path}`,
    "",
    `English sections (${d.en.sections.length}):`, ...list(d.en.sections),
    "",
    `Arabic sections (${d.ar.sections.length}):`, ...list(d.ar.sections),
    "",
    "<english_page_text>", d.enText.slice(0, 7000), "</english_page_text>",
    "",
    "<arabic_page_text>", d.arText.slice(0, 7000) || "(not available)", "</arabic_page_text>",
    "",
    "Write the finished copy for every English and Arabic section.",
  ].join("\n");
}

export async function writeFinalCopy(client: Anthropic, db: SupabaseClient, admin: SupabaseClient, input: FinalCopyInput): Promise<{ copy: FinalCopy; cost: number; model: string }> {
  await assertBudget(db);
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    output_config: { effort: "high", format: betaZodOutputFormat(FinalCopySchema) },
    system: FINAL_COPY_SYSTEM,
    messages: [{ role: "user", content: finalCopyPrompt(input) }],
  });
  const cost = costOf(response.model, response.usage);
  await recordAiUsage(admin, "content_final_copy", totalTokens(response.usage), cost);
  if (response.stop_reason === "refusal") throw new Error("Claude declined to write this copy.");
  if (response.stop_reason === "max_tokens" || !response.parsed_output) throw new Error("The copy was incomplete; please try again.");
  const copy = response.parsed_output;
  if (copy.en.length !== input.en.sections.length || copy.ar.length !== input.ar.sections.length) {
    throw new Error("The copy did not match the draft's sections; please try again.");
  }
  return { copy, cost, model: response.model };
}

// AI search visibility: asks a customer question to Claude with live web search (located in Dubai), then checks
// the answer in code: is the business mentioned, is its site cited, which competitors and sites appear.
// It is a proxy for "how AI assistants answer"; other assistants (ChatGPT, Gemini, Perplexity) are not queried.
// Runner-safe: no server-only imports.
import type Anthropic from "@anthropic-ai/sdk";
import { costOf, FALLBACK_BETA, MODEL, totalTokens, type Usage } from "./claude";

export const WEB_SEARCH_USD = 0.01;     // $10 per 1,000 searches
const MAX_SEARCHES = 5;
const MAX_CONTINUATIONS = 3;            // pause_turn resumptions
// Web search does not accept every country code (AE is refused), so the location is the city and time zone only.
export const SEARCH_LOCATION = { type: "approximate", city: "Dubai", region: "Dubai", timezone: "Asia/Dubai" } as const;

// Neutral on purpose: it must not hint at any company, or the result would be meaningless.
export const VISIBILITY_SYSTEM = `You are a helpful AI assistant answering a question from someone in Dubai, United Arab Emirates.
Search the web for current information before answering. Answer the way a good assistant would for a real customer:
name specific companies or services where that helps, with their websites, and say briefly why you suggest them.
Answer in the language of the question. Keep it under 300 words.`;

export interface AskResult {
  text: string;
  model: string;
  urls: string[];          // URLs cited in the answer (citations and links in the text)
  sources: string[];       // URLs the searches returned
  searches: number;
  tokens: number;
  cost: number;
  stopReason: string | null;
}

type Block = { type: string; [k: string]: unknown };

/** One question, answered with web search. Handles pause_turn (long server-side searches). */
export async function askWithSearch(client: Anthropic, prompt: string, signal?: AbortSignal): Promise<AskResult> {
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
  let text = "", model: string = MODEL, searches = 0, tokens = 0, cost = 0, stopReason: string | null = null;
  const urls = new Set<string>(), sources = new Set<string>();

  let located = true;
  const request = (withLocation: boolean) => client.beta.messages.create({
    model: MODEL, max_tokens: 8000, betas: [FALLBACK_BETA], fallbacks: "default",
    output_config: { effort: "low" },
    system: VISIBILITY_SYSTEM,
    tools: [{ type: "web_search_20260209", name: "web_search", max_uses: MAX_SEARCHES,
      ...(withLocation ? { user_location: SEARCH_LOCATION } : {}) }],
    messages,
  }, { signal });

  for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
    let res;
    try {
      res = await request(located);
    } catch (e) {
      // If the search location is not accepted, search without it (the system prompt still says Dubai).
      if (!located || (e as { status?: number }).status !== 400 || !/user_location|country|city|region|timezone/i.test((e as Error).message)) throw e;
      located = false;
      res = await request(false);
    }
    model = res.model;
    stopReason = res.stop_reason;
    const usage = res.usage as Usage & { server_tool_use?: { web_search_requests?: number } | null };
    const n = usage.server_tool_use?.web_search_requests ?? 0;
    searches += n;
    tokens += totalTokens(usage);
    cost += costOf(res.model, usage) + n * WEB_SEARCH_USD;

    for (const b of res.content as unknown as Block[]) {
      if (b.type === "text") {
        text += String(b.text ?? "");
        for (const c of (b.citations as { url?: string }[] | null | undefined) ?? []) if (c.url) urls.add(c.url);
      } else if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
        for (const r of b.content as { type?: string; url?: string }[]) if (r.type === "web_search_result" && r.url) sources.add(r.url);
      }
    }
    if (res.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
  }
  for (const m of text.matchAll(/https?:\/\/[^\s)\]>"']+/g)) urls.add(m[0].replace(/[.,;:]+$/, ""));
  return { text: text.trim(), model, urls: [...urls], sources: [...sources], searches, tokens, cost, stopReason };
}

export const domainOf = (url: string): string | null => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return null; }
};

export interface Brand { domain: string; names: string[] }          // e.g. toptiertechservices.com, ["Top Tier", "توب تير"]
export interface Competitor { domain: string; name: string | null }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word, case-insensitive; flexible whitespace; works for Arabic too. */
const mentions = (text: string, phrase: string) =>
  phrase.trim().length >= 3 && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(phrase.trim()).replace(/\s+/g, "\\s*")}($|[^\\p{L}\\p{N}])`, "iu").test(text);

export function analyzeAnswer(text: string, urls: string[], brand: Brand, competitors: Competitor[]) {
  const cited = [...new Set(urls.map(domainOf).filter((d): d is string => !!d))];
  const isOwn = (d: string) => d === brand.domain || d.endsWith(`.${brand.domain}`);
  const brandMentioned = brand.names.some((n) => mentions(text, n)) || text.toLowerCase().includes(brand.domain);
  const competitorsMentioned = competitors.filter((c) => {
    const label = c.domain.split(".")[0];
    return cited.some((d) => d === c.domain || d.endsWith(`.${c.domain}`)) || text.toLowerCase().includes(c.domain)
      || (c.name ? mentions(text, c.name) : false) || (label.length >= 5 && mentions(text, label.replace(/-/g, " ")));
  }).map((c) => c.domain);
  return { brand_mentioned: brandMentioned, site_cited: cited.some(isOwn), cited_domains: cited, competitors_mentioned: competitorsMentioned };
}

// ------------------------------------------------------------------ AI readiness of the website

export const AI_CRAWLERS = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "PerplexityBot", "Google-Extended", "Applebot-Extended", "CCBot"] as const;

/** For each AI crawler: "blocked" if robots.txt disallows the whole site for it (its own group, else "*"). */
export function robotsAiAccess(robotsTxt: string): Record<string, "allowed" | "blocked"> {
  const groups: { agents: string[]; disallowAll: boolean; allowRoot: boolean }[] = [];
  let current: (typeof groups)[number] | null = null, lastWasAgent = false;
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) { current = { agents: [], disallowAll: false, allowRoot: false }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "disallow" && value === "/") current.disallowAll = true;
    if (key === "allow" && value === "/") current.allowRoot = true;
  }
  const out: Record<string, "allowed" | "blocked"> = {};
  for (const bot of AI_CRAWLERS) {
    const own = groups.filter((g) => g.agents.includes(bot.toLowerCase()));
    const apply = own.length ? own : groups.filter((g) => g.agents.includes("*"));
    out[bot] = apply.some((g) => g.disallowAll && !g.allowRoot) ? "blocked" : "allowed";
  }
  return out;
}

const BUSINESS_TYPES = /^(Organization|LocalBusiness|HomeAndConstructionBusiness|HVACBusiness|Plumber|HousePainter|Electrician|GeneralContractor|RoofingContractor|ProfessionalService)$/;
export const hasBusinessSchema = (types: string[]) => types.some((t) => BUSINESS_TYPES.test(t));

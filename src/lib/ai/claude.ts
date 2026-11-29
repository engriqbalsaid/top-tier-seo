// Claude API: client, pricing, budget guard and usage recording. Used by the web app (assistant, drafts) and
// by scheduled jobs (reports), so nothing here imports server-only modules. The API key is read from the server
// environment and never leaves it.
import Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";

export const MODEL = "claude-opus-5-5";
/** Server-side refusal fallback: if Claude declines a request, the API retries it on a fallback model. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export class AiConfigError extends Error {}
export class BudgetExceededError extends Error {}

export function claudeClient(env: Record<string, string | undefined> = process.env, fetchImpl?: typeof fetch): Anthropic {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) throw new AiConfigError("ANTHROPIC_API_KEY is not set");
  return new Anthropic({ apiKey, baseURL: env.ANTHROPIC_BASE_URL || undefined, fetch: fetchImpl, maxRetries: 2 });
}

// USD per million tokens. A fallback model may serve a turn, so price by the model that answered.
const PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2 },
  "claude-opus-5": { in: 5, out: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { in: 5, out: 25, cacheRead: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1 },
};

export interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costOf(model: string | null | undefined, u: Usage): number {
  const p = PRICES[model ?? ""] ?? PRICES[MODEL];
  const inT = u.input_tokens ?? 0, outT = u.output_tokens ?? 0, read = u.cache_read_input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0;
  // cache writes cost 1.25x the input price (5-minute cache)
  return (inT * p.in + outT * p.out + read * p.cacheRead + write * p.in * 1.25) / 1_000_000;
}

export const totalTokens = (u: Usage) =>
  (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

/** Throws when this month's AI spend has reached the cap in Settings. */
export async function assertBudget(db: SupabaseClient): Promise<{ spent: number; budget: number }> {
  const { data, error } = await db.rpc("ai_budget_status");
  if (error) throw new Error(`Could not read the AI budget: ${error.message}`);
  const d = (data ?? {}) as { spent_usd?: number; budget_usd?: number };
  const spent = Number(d.spent_usd ?? 0), budget = Number(d.budget_usd ?? 0);
  if (spent >= budget) {
    throw new BudgetExceededError(`This month's AI budget ($${budget.toFixed(2)}) is used up ($${spent.toFixed(2)} spent). Raise it in Settings to continue.`);
  }
  return { spent, budget };
}

/** Records tokens and cost against the monthly budget (service-role client). */
export async function recordAiUsage(admin: SupabaseClient, feature: string, tokens: number, cost: number) {
  await admin.rpc("record_api_usage", {
    p_provider: "anthropic", p_operation: feature, p_requests: 1, p_units: Math.max(0, Math.round(tokens)), p_cost_usd: cost,
  });
}

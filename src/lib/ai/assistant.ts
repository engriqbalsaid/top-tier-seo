// One assistant turn: the user's message, then a streaming tool loop with Claude until it answers.
// Every message (including tool calls and results) is stored, so the conversation replays exactly next time.
import type Anthropic from "@anthropic-ai/sdk";
import type { BetaContentBlockParam, BetaMessage, BetaMessageParam, BetaToolResultBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { SupabaseClient } from "@supabase/supabase-js";
import { assertBudget, costOf, FALLBACK_BETA, MODEL, recordAiUsage, totalTokens } from "./claude";
import { assistantSystem } from "./prompts";
import type { SiteBrief } from "./site-brief";
import { runTool, TOOL_DEFS, type ToolContext } from "./tools";

export type AssistantEvent =
  | { type: "conversation"; id: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "running" | "done" | "error" }
  | { type: "done"; cost_usd: number; stop_reason: string | null }
  | { type: "error"; message: string };

export const MAX_TOOL_ROUNDS = 8;

interface StoredMessage { role: "user" | "assistant"; content: unknown }

/** The conversation as Claude sees it: every stored message, content blocks unchanged (thinking blocks included). */
export function toParams(rows: StoredMessage[]): BetaMessageParam[] {
  return rows.map((r) => ({ role: r.role, content: r.content }) as BetaMessageParam);
}

const textOf = (m: BetaMessage) => m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");

export async function runAssistantTurn(o: {
  client: Anthropic;
  db: SupabaseClient;        // user's session (RLS) for reads
  admin: SupabaseClient;     // service role: stores messages and usage
  userId: string;
  site: SiteBrief;           // the website the conversation is about
  conversationId: string;
  userText: string;
  emit: (e: AssistantEvent) => void;
  signal?: AbortSignal;
}): Promise<{ cost: number }> {
  await assertBudget(o.db);
  const ctx: ToolContext = { db: o.db, admin: o.admin, userId: o.userId, site: o.site };
  const tools = TOOL_DEFS.filter((t) => o.site.publishing || t.name !== "draft_change_request");

  const { data: history, error: hErr } = await o.admin.from("ai_messages").select("role, content")
    .eq("conversation_id", o.conversationId).order("created_at").limit(400);
  if (hErr) throw new Error(`Could not load the conversation: ${hErr.message}`);
  const messages = toParams((history ?? []) as StoredMessage[]);
  const store = async (row: Record<string, unknown>) => {
    const { error } = await o.admin.from("ai_messages").insert({ conversation_id: o.conversationId, ...row });
    if (error) throw new Error(`Could not save the message: ${error.message}`);
  };

  messages.push({ role: "user", content: o.userText });
  await store({ role: "user", content: o.userText, text: o.userText });

  let total = 0;
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const stream = o.client.beta.messages.stream({
      model: MODEL,
      max_tokens: 16000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      output_config: { effort: "medium" },
      cache_control: { type: "ephemeral" },
      system: assistantSystem(o.site),
      tools: round === MAX_TOOL_ROUNDS ? [] : tools, // last round: answer with what it has
      messages,
    }, { signal: o.signal });
    stream.on("text", (delta) => o.emit({ type: "text", delta }));
    const message = await stream.finalMessage();

    const cost = costOf(message.model, message.usage);
    total += cost;
    await recordAiUsage(o.admin, "assistant", totalTokens(message.usage), cost);
    const toolUses = message.content.filter((b) => b.type === "tool_use") as { id: string; name: string; input: unknown }[];
    await store({
      role: "assistant", content: message.content, text: textOf(message), model: message.model, stop_reason: message.stop_reason,
      input_tokens: message.usage.input_tokens ?? 0, output_tokens: message.usage.output_tokens ?? 0,
      cache_read_tokens: message.usage.cache_read_input_tokens ?? 0, cache_write_tokens: message.usage.cache_creation_input_tokens ?? 0,
      cost_usd: cost, tool_calls: toolUses.map((t) => ({ name: t.name, input: t.input })),
    });
    messages.push({ role: "assistant", content: message.content as BetaContentBlockParam[] });

    if (message.stop_reason === "refusal") {
      o.emit({ type: "text", delta: "\n\n_The request was declined. Try rephrasing it._" });
      break;
    }
    if (message.stop_reason === "max_tokens" && toolUses.length) {
      o.emit({ type: "error", message: "The answer was cut off. Please ask a narrower question." });
      break;
    }
    if (!toolUses.length || message.stop_reason !== "tool_use") break;

    const results: BetaToolResultBlockParam[] = [];
    for (const t of toolUses) {
      o.emit({ type: "tool", name: t.name, status: "running" });
      const r = await runTool(t.name, t.input, ctx);
      o.emit({ type: "tool", name: t.name, status: r.isError ? "error" : "done" });
      results.push({ type: "tool_result", tool_use_id: t.id, content: r.content, is_error: r.isError || undefined });
    }
    messages.push({ role: "user", content: results });
    await store({ role: "user", content: results, text: "" });
    await assertBudget(o.db); // stop mid-loop if the cap was reached
  }

  await o.admin.from("ai_conversations").update({ updated_at: new Date().toISOString() }).eq("id", o.conversationId);
  o.emit({ type: "done", cost_usd: Math.round(total * 10000) / 10000, stop_reason: null });
  return { cost: total };
}

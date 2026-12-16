import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { runAssistantTurn, type AssistantEvent } from "@/lib/ai/assistant";
import { AiConfigError, BudgetExceededError, claudeClient } from "@/lib/ai/claude";
import { currentSiteId } from "@/lib/site";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadSiteBrief, type SiteBrief } from "@/lib/ai/site-brief";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const Body = z.object({ conversation_id: z.uuid().nullable().optional(), message: z.string().trim().min(1).max(4000) });

/** One question to the assistant. Streams newline-delimited JSON events (see AssistantEvent). */
export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", auth.user.id).maybeSingle();
  if (!profile?.role) return NextResponse.json({ error: "Your account has no role yet" }, { status: 403 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Write a message of up to 4,000 characters" }, { status: 400 });

  let client;
  try { client = claudeClient(); } catch (e) {
    return NextResponse.json({ error: e instanceof AiConfigError ? "The AI assistant is not set up: ANTHROPIC_API_KEY is missing." : "AI unavailable" }, { status: 503 });
  }

  // a conversation must belong to the person asking (admins can read others' conversations, not write in them)
  let conversationId = parsed.data.conversation_id ?? null;
  if (conversationId) {
    const { data: conv } = await supabase.from("ai_conversations").select("id, user_id").eq("id", conversationId).maybeSingle();
    if (!conv || conv.user_id !== auth.user.id) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  } else {
    const title = parsed.data.message.replace(/\s+/g, " ").slice(0, 80);
    const { data: conv, error } = await supabase.from("ai_conversations").insert({ user_id: auth.user.id, title }).select("id").single();
    if (error) return NextResponse.json({ error: "Could not start a conversation" }, { status: 500 });
    conversationId = conv.id;
  }

  const admin = createAdminClient(await currentSiteId());
  let site: SiteBrief;
  try { site = await loadSiteBrief(supabase); } catch {
    return NextResponse.json({ error: "This website's settings could not be read." }, { status: 500 });
  }
  await admin.from("activity_logs").insert({ actor_type: "user", actor_id: auth.user.id, actor_label: auth.user.email, module: "assistant",
    action: "assistant.question", entity_type: "ai_conversation", entity_id: conversationId, details: { length: parsed.data.message.length } });

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (e: AssistantEvent) => controller.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
      emit({ type: "conversation", id: conversationId! });
      try {
        await runAssistantTurn({ client, db: supabase, admin, userId: auth.user.id, site, conversationId: conversationId!, userText: parsed.data.message, emit, signal: req.signal });
      } catch (e) {
        const known = e instanceof BudgetExceededError || e instanceof AiConfigError;
        console.error("assistant error", (e as Error).message);
        emit({ type: "error", message: known ? (e as Error).message : "Something went wrong while answering. Please try again." });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}

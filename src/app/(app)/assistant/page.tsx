import type { Metadata } from "next";
import Link from "next/link";
import { Archive, Plus } from "lucide-react";
import { archiveConversation, setRecommendationStatus } from "@/app/actions/ai";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { cn, formatDubai } from "@/lib/utils";
import { Chat, type ChatMessage } from "./chat";

export const metadata: Metadata = { title: "AI SEO assistant" };

interface Row { role: "user" | "assistant"; text: string; tool_calls: { name: string }[]; cost_usd: number; content: unknown }

/** Merges stored rows into chat bubbles: tool-result rows are hidden; an answer spanning tool rounds is one bubble. */
function toChat(rows: Row[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const r of rows) {
    if (r.role === "user") {
      if (typeof r.content === "string" && r.text) out.push({ role: "user", text: r.text, tools: [] });
      continue;
    }
    const last = out[out.length - 1];
    const tools = (r.tool_calls ?? []).map((t) => t.name);
    if (last?.role === "assistant") {
      last.text = [last.text, r.text].filter(Boolean).join("\n\n");
      last.tools = [...new Set([...last.tools, ...tools])];
      last.cost = (last.cost ?? 0) + Number(r.cost_usd);
    } else out.push({ role: "assistant", text: r.text, tools, cost: Number(r.cost_usd) });
  }
  return out;
}

const NEXT_STATUS: Record<string, [string, string][]> = {
  open: [["accepted", "Accept"], ["done", "Done"], ["dismissed", "Dismiss"]],
  accepted: [["done", "Done"], ["dismissed", "Dismiss"]],
};

export default async function AssistantPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, user, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const current = typeof sp.c === "string" && /^[0-9a-f-]{36}$/i.test(sp.c) ? sp.c : null;

  const [{ data: convs }, { data: rows }, { data: recs }, { data: budget }] = await Promise.all([
    supabase.from("ai_conversations").select("id, title, updated_at").eq("user_id", user.id).eq("archived", false)
      .order("updated_at", { ascending: false }).limit(50),
    current ? supabase.from("ai_messages").select("role, text, tool_calls, cost_usd, content").eq("conversation_id", current).order("created_at")
      : Promise.resolve({ data: [] }),
    supabase.from("seo_recommendations").select("id, title, rationale, module, impact, effort, status, source, created_at, seo_pages(path)")
      .in("status", ["open", "accepted"]).order("impact", { ascending: false }).order("created_at", { ascending: false }).limit(30),
    supabase.rpc("ai_budget_status"),
  ]);
  const b = budget as { spent_usd: number; budget_usd: number } | null;
  const disabled = !process.env.ANTHROPIC_API_KEY
    ? "The AI assistant is not set up yet: add ANTHROPIC_API_KEY to the server's environment variables."
    : b && Number(b.spent_usd) >= Number(b.budget_usd) ? "This month's AI budget is used up. Raise it in Settings to continue." : null;

  return (
    <>
      <PageHeader title="AI SEO assistant"
        description={`Ask Claude about your SEO data. It reads the dashboard (with your permissions) and can save recommendations; it never changes the website. AI spend this month: $${Number(b?.spent_usd ?? 0).toFixed(2)} of $${Number(b?.budget_usd ?? 0).toFixed(0)}.`} />
      <div className="grid gap-6 xl:grid-cols-[14rem_1fr_20rem]">
        <nav aria-label="Conversations" className="space-y-1">
          <Link href="/assistant" className={cn("flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium", !current ? "bg-ink-900 text-white" : "text-ink-800 hover:bg-ink-100")}>
            <Plus className="size-4" /> New conversation
          </Link>
          {(convs ?? []).map((c) => (
            <div key={c.id} className={cn("flex items-center rounded-lg", c.id === current ? "bg-ink-200" : "hover:bg-ink-100")}>
              <Link href={`/assistant?c=${c.id}`} className="min-w-0 flex-1 px-3 py-2">
                <p className="truncate text-sm text-ink-900" dir="auto">{c.title}</p>
                <p className="text-[11px] text-ink-500">{formatDubai(c.updated_at)}</p>
              </Link>
              {c.id === current && (
                <form action={archiveConversation}>
                  <input type="hidden" name="id" value={c.id} />
                  <button type="submit" title="Archive this conversation" aria-label="Archive this conversation" className="p-2 text-ink-500 hover:text-ink-900">
                    <Archive className="size-4" />
                  </button>
                </form>
              )}
            </div>
          ))}
        </nav>

        <Chat key={current ?? "new"} conversationId={current} initial={toChat((rows ?? []) as Row[])} disabled={disabled} />

        <Card className="self-start">
          <CardHeader title="Recommendations" description="Saved by the assistant or the team. Title and description changes go through the Approval center." />
          <CardBody>
            {!recs?.length ? <EmptyState title="None yet">Ask the assistant what to improve, then ask it to save the actions.</EmptyState> : (
              <ul className="space-y-3">
                {recs.map((r) => {
                  const path = (r.seo_pages as unknown as { path: string } | null)?.path;
                  return (
                    <li key={r.id} className="border-b border-ink-100 pb-3 last:border-0">
                      <p className="text-sm font-medium text-ink-900" dir="auto">{r.title}</p>
                      <p className="mt-0.5 line-clamp-3 text-xs text-ink-600" dir="auto">{r.rationale}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-ink-500">
                        <Badge tone={r.impact >= 4 ? "brand" : "neutral"}>impact {r.impact}</Badge>
                        <Badge>effort {r.effort}</Badge>
                        {r.status === "accepted" && <Badge tone="success">accepted</Badge>}
                        {path && <bdi className="truncate">{path}</bdi>}
                      </div>
                      {canEdit && (
                        <div className="mt-2 flex gap-1">
                          {(NEXT_STATUS[r.status] ?? []).map(([s, label]) => (
                            <ActionForm key={s} action={setRecommendationStatus} hideSuccess>
                              <input type="hidden" name="id" value={r.id} />
                              <input type="hidden" name="status" value={s} />
                              <SubmitButton variant={s === "dismissed" ? "ghost" : "secondary"} className="h-7 px-2 text-xs">{label}</SubmitButton>
                            </ActionForm>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>
    </>
  );
}

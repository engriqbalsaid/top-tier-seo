"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Bot, Send, User } from "lucide-react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui";
import { cn } from "@/lib/utils";

export interface ChatMessage { role: "user" | "assistant"; text: string; tools: string[]; cost?: number }

const TOOL_LABELS: Record<string, string> = {
  search_performance: "Search Console", analytics: "Analytics", page_report: "the page", content_opportunities: "content scores",
  keywords: "keywords", technical_issues: "the technical audit", cannibalization: "cannibalization",
  backlinks_and_competitors: "backlinks and competitors", save_recommendation: "saving a recommendation", draft_change_request: "drafting a change request",
};

const SUGGESTIONS = [
  "How did search traffic change over the last 28 days, and why?",
  "Which 3 pages should we improve first, and what exactly should we change?",
  "Are any of our pages competing with each other in Google?",
  "How do we compare with our competitors?",
];

export function Chat({ conversationId, initial, disabled }: { conversationId: string | null; initial: ChatMessage[]; disabled: string | null }) {
  const router = useRouter();
  const [messages, setMessages] = useState<ChatMessage[]>(initial);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const convRef = useRef<string | null>(conversationId);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [messages, activity]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true); setError(null); setInput("");
    setMessages((m) => [...m, { role: "user", text: message, tools: [] }, { role: "assistant", text: "", tools: [] }]);
    const update = (f: (a: ChatMessage) => ChatMessage) => setMessages((m) => [...m.slice(0, -1), f(m[m.length - 1])]);
    let isNew = !convRef.current;
    try {
      const res = await fetch("/api/assistant", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversation_id: convRef.current, message }),
      });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? `Request failed (${res.status})`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          const e = JSON.parse(line);
          if (e.type === "conversation") { isNew = isNew || convRef.current !== e.id; convRef.current = e.id; }
          else if (e.type === "text") { setActivity(null); update((a) => ({ ...a, text: a.text + e.delta })); }
          else if (e.type === "tool") {
            setActivity(e.status === "running" ? `Looking at ${TOOL_LABELS[e.name] ?? e.name}…` : null);
            if (e.status !== "running") update((a) => ({ ...a, tools: [...new Set([...a.tools, e.name])] }));
          } else if (e.type === "done") update((a) => ({ ...a, cost: e.cost_usd }));
          else if (e.type === "error") setError(e.message);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false); setActivity(null);
      setMessages((m) => (m[m.length - 1]?.role === "assistant" && !m[m.length - 1].text ? m.slice(0, -1) : m));
      if (isNew && convRef.current) router.replace(`/assistant?c=${convRef.current}`, { scroll: false });
      router.refresh();
    }
  }

  return (
    <div className="flex min-h-[60vh] flex-col">
      <div className="flex-1 space-y-4 pb-4" aria-live="polite">
        {!messages.length && (
          <div className="py-6">
            <p className="text-sm text-ink-600">Ask about your search performance, pages, keywords, technical issues, links or competitors. The assistant reads your dashboard data; it cannot change the website.</p>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" disabled={!!disabled || busy} onClick={() => send(s)}
                  className="rounded-lg border border-ink-200 bg-white px-3 py-2 text-start text-sm text-ink-800 hover:border-red-300 disabled:opacity-50">{s}</button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={cn("flex gap-3", m.role === "user" && "flex-row-reverse")}>
            <span className={cn("grid size-7 shrink-0 place-items-center rounded-full", m.role === "user" ? "bg-ink-200 text-ink-700" : "bg-primary text-white")} aria-hidden>
              {m.role === "user" ? <User className="size-4" /> : <Bot className="size-4" />}
            </span>
            <div className={cn("max-w-[85%] rounded-xl px-4 py-3", m.role === "user" ? "bg-ink-900 text-white" : "border border-ink-200 bg-white")}>
              {m.role === "user" ? <p dir="auto" className="whitespace-pre-wrap text-sm">{m.text}</p>
                : m.text ? <Markdown>{m.text}</Markdown> : <p className="text-sm text-ink-500">{activity ?? "Thinking…"}</p>}
              {m.role === "assistant" && (m.tools.length > 0 || m.cost != null) && (
                <p className="mt-2 text-[11px] text-ink-500">
                  {m.tools.length > 0 && <>Checked: {m.tools.map((t) => TOOL_LABELS[t] ?? t).join(", ")}</>}
                  {m.cost != null && <> · ${m.cost.toFixed(3)}</>}
                </p>
              )}
            </div>
          </div>
        ))}
        {activity && messages[messages.length - 1]?.text && <p className="ps-10 text-xs text-ink-500">{activity}</p>}
        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-error">{error}</p>}
        <div ref={endRef} />
      </div>
      <form onSubmit={(e) => { e.preventDefault(); send(input); }} className="sticky bottom-0 flex gap-2 border-t border-ink-100 bg-ink-50 pt-3">
        <label htmlFor="ask" className="sr-only">Message</label>
        <textarea id="ask" dir="auto" rows={2} value={input} maxLength={4000} disabled={!!disabled || busy}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(input); } }}
          placeholder={disabled ?? "Ask about your SEO… (Enter to send, Shift+Enter for a new line)"}
          className="min-h-11 flex-1 resize-none rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm focus:border-red-600 focus:outline-none focus:ring-2 focus:ring-red-100 disabled:bg-ink-100" />
        <Button type="submit" disabled={!!disabled || busy || !input.trim()} aria-label="Send"><Send className="size-4" /></Button>
      </form>
    </div>
  );
}

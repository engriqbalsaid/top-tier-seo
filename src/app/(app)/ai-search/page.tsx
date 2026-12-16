import type { Metadata } from "next";
import { currentSite } from "@/lib/site";
import { CircleCheck, CircleX } from "lucide-react";
import { addVisibilityPrompt, deleteVisibilityPrompt, setVisibilityPromptActive, setVisibilityPromptTarget } from "@/app/actions/ai-search";
import { runTaskNow } from "@/app/actions/settings";
import { ActionForm, FieldError, SubmitButton } from "@/components/action-form";
import { LineChart } from "@/components/charts/line-chart";
import { RefreshControl } from "@/components/refresh-control";
import { Badge, Card, CardBody, CardHeader, EmptyState, Input, Label, PageHeader, Stat } from "@/components/ui";
import { citationStatus, NEEDS_WORK, STATUS_LABEL, type CitationStatus } from "@/lib/ai/visibility-targets";
import { requireUser, roleAtLeast } from "@/lib/auth";
import Link from "next/link";
import { fmtInt } from "@/lib/format";
import { formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "AI search visibility" };

interface Overview {
  checks: number; mention_rate: number | null; cite_rate: number | null; cost_usd: number;
  weekly: { week: string; checks: number; mention_rate: number; cite_rate: number }[];
  top_domains: { domain: string; count: number }[]; competitors: { domain: string; count: number }[];
}
interface Check {
  prompt_id: string; checked_at: string; brand_mentioned: boolean; site_cited: boolean; cited_domains: string[];
  competitors_mentioned: string[]; answer: string; error: string | null; searches: number; cost_usd: number; cited_urls: string[];
}
interface Prompt {
  id: string; prompt: string; locale: string; topic: string | null; active: boolean; target_method: string | null; target_path: string | null;
  target: { id: string; path: string; url: string } | null;
}
const TONE: Record<CitationStatus, "success" | "warning" | "error" | "neutral"> = {
  page_cited: "success", other_page: "warning", lost: "error", not_cited: "error", unknown: "neutral",
};
interface Readiness {
  checked_at: string;
  llms_txt: { status?: number; bytes?: number; has_title?: boolean };
  robots: Record<string, string>;
  schema: { home_types?: Record<string, string[]>; has_business?: boolean; audited?: boolean };
}

const pct = (v: number | null | undefined) => (v == null ? "–" : `${Math.round(Number(v) * 100)}%`);
const Yes = ({ ok, label }: { ok: boolean; label: string }) => ok
  ? <CircleCheck className="inline size-4 text-success" aria-label={`${label}: yes`} />
  : <CircleX className="inline size-4 text-ink-300" aria-label={`${label}: no`} />;

export default async function AiSearchPage() {
  const { supabase, profile } = await requireUser();
  const site = await currentSite();
  const canEdit = roleAtLeast(profile?.role, "editor"), isAdmin = roleAtLeast(profile?.role, "admin");
  const [{ data: ov }, { data: prompts }, { data: checks }, { data: ready }, { data: budget }] = await Promise.all([
    supabase.rpc("ai_visibility_overview", { p_days: 90 }),
    supabase.from("ai_visibility_prompts").select("id, prompt, locale, topic, active, target_method, target_path, target:seo_pages(id, path, url)").order("locale").order("created_at"),
    supabase.from("ai_visibility_checks").select("prompt_id, checked_at, brand_mentioned, site_cited, cited_domains, cited_urls, competitors_mentioned, answer, error, searches, cost_usd")
      .order("checked_at", { ascending: false }).limit(500),
    supabase.from("ai_readiness_checks").select("checked_at, llms_txt, robots, schema").order("checked_at", { ascending: false }).limit(1).maybeSingle(),
    supabase.rpc("ai_budget_status"),
  ]);
  const o = ov as Overview | null;
  const latest = new Map<string, Check>();
  const recent = new Map<string, Check[]>();
  for (const c of (checks ?? []) as Check[]) {
    if (!latest.has(c.prompt_id)) latest.set(c.prompt_id, c);
    const a = recent.get(c.prompt_id) ?? [];
    if (a.length < 4) a.push(c);
    recent.set(c.prompt_id, a);
  }
  const list = (prompts ?? []) as unknown as Prompt[];
  const status = new Map(list.map((p) => [p.id, citationStatus(p.target?.url ?? null, recent.get(p.id) ?? [])]));
  const toImprove = new Map<string, { path: string; questions: string[]; lost: boolean }>();
  for (const p of list) {
    const st = status.get(p.id)!;
    if (!p.active || !p.target || !NEEDS_WORK.has(st)) continue;
    const e = toImprove.get(p.target.id) ?? { path: p.target.path, questions: [], lost: false };
    e.questions.push(p.prompt); e.lost ||= st === "lost";
    toImprove.set(p.target.id, e);
  }
  const r = ready as Readiness | null;
  const blocked = r ? Object.entries(r.robots).filter(([k, v]) => k !== "error" && v === "blocked").map(([k]) => k) : [];
  const b = budget as { spent_usd: number; budget_usd: number } | null;
  const active = (prompts ?? []).filter((p) => p.active).length;

  return (
    <>
      <PageHeader title="AI search visibility"
        description="How an AI assistant with live web search (Claude, searching from Dubai) answers the questions your customers ask, and whether it recommends or cites you. Checked weekly. ChatGPT, Gemini and Perplexity are not queried; treat this as an indicator."
        action={canEdit ? (
          <div className="flex flex-wrap items-start justify-end gap-3">
            <RefreshControl module="ai" />
            {isAdmin && (
              <ActionForm action={runTaskNow} className="flex flex-col items-end gap-1">
                <input type="hidden" name="task_key" value="ai_visibility" />
                <SubmitButton variant="secondary" pendingText="Starting…">Check now</SubmitButton>
                <p className="text-xs text-ink-500">{active} question(s), about $0.05–0.15 each</p>
              </ActionForm>
            )}
          </div>
        ) : undefined} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Mentioned in answers" value={pct(o?.mention_rate)} hint={`${fmtInt(o?.checks ?? 0)} answers in 90 days`} />
        <Stat label="Your site cited" value={pct(o?.cite_rate)} hint={`${site?.domain ?? "Your site"} among the sources`} />
        <Stat label="Tracked questions" value={fmtInt(active)} hint={`${(prompts ?? []).length - active} paused`} />
        <Stat label="Cost (90 days)" value={`$${Number(o?.cost_usd ?? 0).toFixed(2)}`} hint={b ? `AI budget: $${Number(b.spent_usd).toFixed(2)} of $${Number(b.budget_usd).toFixed(0)} this month` : undefined} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Mention rate per week" description={`Share of answers that mention ${site?.short_name ?? "your business"}`} />
          <CardBody>
            {(o?.weekly.length ?? 0) >= 2
              ? <LineChart label="Mentioned" valueFormat="percent" summary="latest" data={o!.weekly.map((w) => ({ date: w.week, value: Math.round(Number(w.mention_rate) * 100) }))} />
              : <EmptyState title="Needs two weekly checks">The trend appears after the second weekly run.</EmptyState>}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="AI readiness of the website" description={r ? `Checked ${formatDubai(r.checked_at)}` : "Not checked yet"} />
          <CardBody className="space-y-3 text-sm">
            {!r ? <EmptyState title="Runs with the weekly check" /> : (
              <>
                <p><Yes ok={r.llms_txt.status === 200} label="llms.txt" /> <b>llms.txt</b>{" "}
                  {r.llms_txt.status === 200 ? `found (${fmtInt(r.llms_txt.bytes ?? 0)} bytes)` : "missing: a short Markdown summary of the business and key pages at /llms.txt helps AI tools."}</p>
                <p><Yes ok={!blocked.length && !("error" in r.robots)} label="AI crawlers" /> <b>AI crawlers</b>{" "}
                  {"error" in r.robots ? String(r.robots.error) : blocked.length ? `blocked in robots.txt: ${blocked.join(", ")}` : "all allowed in robots.txt"}</p>
                <p><Yes ok={!!r.schema.has_business} label="Business markup" /> <b>Business structured data</b>{" "}
                  {!r.schema.audited ? "home pages not audited yet (technical audit)" : r.schema.has_business ? "Organization / LocalBusiness on the home page" : "no Organization or LocalBusiness markup on the home page"}</p>
                {!("error" in r.robots) && (
                  <details className="text-xs text-ink-600"><summary className="cursor-pointer">Crawlers</summary>
                    <ul className="mt-1 grid grid-cols-2 gap-1">{Object.entries(r.robots).map(([k, v]) => <li key={k}>{k}: <span className={v === "blocked" ? "text-error" : "text-success"}>{v}</span></li>)}</ul>
                  </details>
                )}
              </>
            )}
          </CardBody>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title="Pages to improve for AI answers"
          description="Pages that should answer a tracked question but are not cited for it. The nightly automation (Settings → Automation) rewrites their title and description first, written to answer these questions, when the page scores below the threshold." />
        <CardBody className="p-0">
          {!toImprove.size ? <div className="p-5"><EmptyState title="Nothing to improve yet">Appears after a weekly check, for questions with a target page.</EmptyState></div> : (
            <ul className="divide-y divide-ink-100">
              {[...toImprove.entries()].sort((a, b) => Number(b[1].lost) - Number(a[1].lost) || b[1].questions.length - a[1].questions.length).map(([id, e]) => (
                <li key={id} className="px-5 py-3 text-sm">
                  <p className="font-medium text-ink-900" dir="auto"><Link href={`/content/${id}`} className="hover:underline">{e.path}</Link>
                    {e.lost && <Badge className="ms-1.5" tone="error">citation lost</Badge>}</p>
                  <ul className="mt-1 list-disc ps-5 text-xs text-ink-600">{e.questions.map((q) => <li key={q} dir="auto">{q}</li>)}</ul>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <Card className="mt-6">
        <CardHeader title="Questions" description="Latest answer per question. Open a row to read the answer and the sources." />
        <CardBody className="p-0">
          {!prompts?.length ? <div className="p-5"><EmptyState title="No questions yet" /></div> : (
            <ul className="divide-y divide-ink-100">
              {list.map((p) => {
                const c = latest.get(p.id);
                const st = status.get(p.id)!;
                return (
                  <li key={p.id} className="px-5 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-ink-900" dir="auto">
                          <Badge className="me-1.5">{p.locale.toUpperCase()}</Badge>{p.prompt}
                          {!p.active && <Badge className="ms-1.5" tone="neutral">paused</Badge>}
                        </p>
                        {c ? (
                          c.error ? <p className="mt-1 text-xs text-error">{formatDubai(c.checked_at)}: {c.error}</p> : (
                            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-600">
                              <span><Yes ok={c.brand_mentioned} label="Mentioned" /> mentioned</span>
                              <span><Yes ok={c.site_cited} label="Cited" /> site cited</span>
                              {c.competitors_mentioned.length > 0 && <span>competitors: {c.competitors_mentioned.join(", ")}</span>}
                              <span className="text-ink-400">{formatDubai(c.checked_at)} · {c.searches} search(es) · ${Number(c.cost_usd).toFixed(3)}</span>
                            </div>
                          )
                        ) : <p className="mt-1 text-xs text-ink-500">Not asked yet</p>}
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-600">
                          <span>Page that should answer it:</span>
                          {p.target ? <Link href={`/content/${p.target.id}`} className="font-medium text-ink-800 hover:underline" dir="auto">{p.target.path}</Link>
                            : p.target_path ? <span className="text-ink-500" dir="auto"><bdi>{p.target_path}</bdi> <span className="text-ink-400">(planned: linked after the next sitemap import)</span></span>
                            : <span className="text-ink-400">{p.target_method === "manual" ? "none" : "not matched yet"}</span>}
                          {p.target && <span className="text-ink-400">({p.target_method === "manual" ? "chosen" : "matched automatically"})</span>}
                          {p.target && <Badge tone={TONE[st]}>{STATUS_LABEL[st]}</Badge>}
                        </div>
                        {canEdit && (
                          <details className="mt-1">
                            <summary className="cursor-pointer text-xs text-ink-500">Change page</summary>
                            <ActionForm action={setVisibilityPromptTarget} className="mt-1 flex flex-wrap items-start gap-2">
                              <input type="hidden" name="id" value={p.id} />
                              <div>
                                <Input name="target" aria-label="Page address" defaultValue={p.target?.path ?? ""} placeholder={p.locale === "ar" ? "/ar/…" : "/services/…"} className="h-8 w-72 text-xs" dir="auto" />
                                <FieldError name="target" />
                              </div>
                              <SubmitButton variant="secondary" className="h-8 px-2 text-xs">Save</SubmitButton>
                            </ActionForm>
                            <p className="mt-1 text-xs text-ink-400">A page address, “none”, or empty to match automatically.</p>
                          </details>
                        )}
                      </div>
                      {canEdit && (
                        <div className="flex gap-1">
                          <ActionForm action={setVisibilityPromptActive} hideSuccess>
                            <input type="hidden" name="id" value={p.id} /><input type="hidden" name="active" value={String(!p.active)} />
                            <SubmitButton variant="ghost" className="h-7 px-2 text-xs">{p.active ? "Pause" : "Resume"}</SubmitButton>
                          </ActionForm>
                          {isAdmin && (
                            <ActionForm action={deleteVisibilityPrompt} hideSuccess>
                              <input type="hidden" name="id" value={p.id} />
                              <SubmitButton variant="ghost" className="h-7 px-2 text-xs text-error">Delete</SubmitButton>
                            </ActionForm>
                          )}
                        </div>
                      )}
                    </div>
                    {c && !c.error && (
                      <details className="mt-2">
                        <summary className="cursor-pointer text-xs font-medium text-ink-600">Answer and sources</summary>
                        <p className="mt-2 whitespace-pre-line rounded-lg bg-ink-50 p-3 text-sm text-ink-800" dir="auto">{c.answer}</p>
                        {c.cited_domains.length > 0 && <p className="mt-1 text-xs text-ink-500">Cited: {c.cited_domains.join(" · ")}</p>}
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </CardBody>
      </Card>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        {([["Most cited sites", o?.top_domains ?? [], "Where the answers get their information (90 days)"],
           ["Competitors mentioned", o?.competitors ?? [], "Your tracked competitors that the answers name or cite"]] as const).map(([title, rows, desc]) => (
          <Card key={title}>
            <CardHeader title={title} description={desc} />
            <CardBody>
              {!rows.length ? <EmptyState title="None yet" /> : (
                <ul className="space-y-1.5 text-sm">{rows.map((d) => <li key={d.domain} className="flex justify-between gap-3"><span className="truncate text-ink-800">{d.domain}</span><span className="tabular-nums text-ink-600">{d.count}</span></li>)}</ul>
              )}
            </CardBody>
          </Card>
        ))}
        {canEdit && (
          <Card>
            <CardHeader title="Track a question" description="Phrase it the way a customer would ask an AI assistant." />
            <CardBody>
              <ActionForm action={addVisibilityPrompt} className="space-y-3">
                <div>
                  <Label htmlFor="prompt">Question</Label>
                  <Input id="prompt" name="prompt" required maxLength={500} dir="auto" placeholder="Who installs ducted AC in Dubai Hills?" />
                  <FieldError name="prompt" />
                </div>
                <div className="flex gap-2">
                  <div className="w-28">
                    <Label htmlFor="locale">Language</Label>
                    <select id="locale" name="locale" className="h-10 w-full rounded-lg border border-ink-200 px-2 text-sm"><option value="en">English</option><option value="ar">Arabic</option></select>
                  </div>
                  <div className="flex-1">
                    <Label htmlFor="topic">Topic</Label>
                    <Input id="topic" name="topic" maxLength={80} placeholder="AC" />
                  </div>
                </div>
                <SubmitButton>Add question</SubmitButton>
              </ActionForm>
            </CardBody>
          </Card>
        )}
      </div>
    </>
  );
}

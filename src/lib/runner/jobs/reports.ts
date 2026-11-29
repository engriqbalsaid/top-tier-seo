import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { AiConfigError, claudeClient, costOf, FALLBACK_BETA, MODEL, recordAiUsage, totalTokens } from "@/lib/ai/claude";
import { REPORT_SYSTEM } from "@/lib/ai/prompts";
import { COMPANY_ID } from "@/lib/constants";
import { addDays, isoDate } from "@/lib/seo/dates";
import type { TaskContext, TaskHandler } from "../tasks";

export const SummarySchema = z.object({
  headline: z.string().describe("One sentence: the most important thing about this period"),
  highlights: z.array(z.string()).describe("2-5 good news items with numbers"),
  concerns: z.array(z.string()).describe("0-5 problems or risks with numbers"),
  actions: z.array(z.string()).describe("2-5 concrete next actions, most valuable first"),
});
export type Summary = z.infer<typeof SummarySchema>;

type Kind = "daily" | "weekly";
const dubaiToday = (now: Date) => isoDate(new Date(now.getTime() + 4 * 3_600_000));

/** All figures the report is written from (also stored with the report). */
export async function gatherReportData(db: SupabaseClient, kind: Kind, now: Date) {
  const days = kind === "daily" ? 1 : 7;
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { data: range } = await db.rpc("google_data_range");
  const r = (range ?? {}) as { gsc_last: string | null; ga4_last: string | null };
  const gsc = r.gsc_last ? { from: addDays(r.gsc_last, -(days - 1)), to: r.gsc_last } : null;
  const ga4 = r.ga4_last ? { from: addDays(r.ga4_last, -(days - 1)), to: r.ga4_last } : null;

  const [search, pages, queries, analytics, keywords, issues, indexing, refs, runs, recs, ai] = await Promise.all([
    gsc ? db.rpc("gsc_summary", { p_from: gsc.from, p_to: gsc.to, p_locale: null }) : null,
    gsc ? db.rpc("gsc_top_pages", { p_from: gsc.from, p_to: gsc.to, p_locale: null, p_limit: 200 }) : null,
    gsc ? db.rpc("gsc_top_queries", { p_from: gsc.from, p_to: gsc.to, p_locale: null, p_limit: 10 }) : null,
    ga4 ? db.rpc("ga4_summary", { p_from: ga4.from, p_to: ga4.to, p_channel: "Organic Search" }) : null,
    db.rpc("keyword_overview", { p_from: gsc?.from ?? isoDate(now), p_to: gsc?.to ?? isoDate(now) }),
    db.from("audit_issues").select("issue_code, severity").is("resolved_at", null).gte("first_seen_at", since),
    db.rpc("indexing_overview"),
    db.from("referring_domains").select("domain, domain_authority, first_seen_on, lost_on").or(`first_seen_on.gte.${since.slice(0, 10)},lost_on.gte.${since.slice(0, 10)}`),
    db.from("research_runs").select("module, mode, status, summary").in("status", ["failed", "timeout"]).gte("started_at", since),
    db.from("seo_recommendations").select("title, impact, status, created_at").eq("status", "open").order("impact", { ascending: false }).limit(10),
    db.rpc("ai_budget_status"),
  ]);
  type P = { path: string; clicks: number; prev_clicks: number };
  const movers = ((pages?.data ?? []) as P[]).map((p) => ({ path: p.path, clicks: Number(p.clicks), change: Number(p.clicks) - Number(p.prev_clicks) }));
  const rankChanges = ((keywords.data ?? []) as { keyword: string; rank: number | null; rank_prev: number | null }[])
    .filter((k) => k.rank != null && k.rank_prev != null && Math.abs(k.rank_prev - k.rank) >= 3)
    .map((k) => ({ keyword: k.keyword, from: k.rank_prev, to: k.rank })).slice(0, 10);
  const issueCounts: Record<string, number> = {};
  for (const i of (issues.data ?? []) as { issue_code: string; severity: string }[]) issueCounts[`${i.severity}:${i.issue_code}`] = (issueCounts[`${i.severity}:${i.issue_code}`] ?? 0) + 1;
  const refRows = (refs.data ?? []) as { domain: string; domain_authority: number | null; first_seen_on: string; lost_on: string | null }[];

  return {
    kind, generated_at: now.toISOString(),
    search_console: gsc ? { period: gsc, totals: search?.data, top_queries: queries?.data,
      biggest_gains: [...movers].sort((a, b) => b.change - a.change).filter((m) => m.change > 0).slice(0, 5),
      biggest_losses: [...movers].sort((a, b) => a.change - b.change).filter((m) => m.change < 0).slice(0, 5) } : "not connected",
    organic_analytics: ga4 ? { period: ga4, totals: analytics?.data } : "not connected",
    ranking_changes_7d: rankChanges,
    new_technical_issues: issueCounts,
    indexing: indexing.data,
    referring_domains: { new: refRows.filter((d) => !d.lost_on).map((d) => d.domain), lost: refRows.filter((d) => d.lost_on).map((d) => d.domain) },
    failed_jobs: runs.data ?? [],
    open_recommendations: recs.data ?? [],
    ai_spend_this_month: ai.data,
  };
}

async function sendEmail(ctx: TaskContext, to: string[], subject: string, html: string) {
  const res = await ctx.fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${ctx.env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: ctx.env.NOTIFY_EMAIL_FROM, to, subject, html }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function reportEmailHtml(kind: Kind, period: { start: string; end: string }, s: Summary, appUrl?: string): string {
  const list = (title: string, items: string[], color: string) => items.length
    ? `<h3 style="margin:20px 0 6px;font-size:15px;color:${color}">${title}</h3><ul style="margin:0;padding-left:20px">${items.map((i) => `<li style="margin:4px 0">${esc(i)}</li>`).join("")}</ul>` : "";
  return `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;color:#1a1819;line-height:1.5">
<p style="font-size:12px;color:#6e6767;margin:0">Top Tier SEO · ${kind === "daily" ? "Daily" : "Weekly"} report · ${esc(period.start)}${period.start !== period.end ? ` – ${esc(period.end)}` : ""}</p>
<h2 style="font-size:20px;margin:8px 0 12px">${esc(s.headline)}</h2>
${list("Highlights", s.highlights, "#15803d")}${list("Concerns", s.concerns, "#b3001a")}${list("Next actions", s.actions, "#1a1819")}
${appUrl ? `<p style="margin-top:24px"><a href="${esc(appUrl)}/reports" style="color:#d4001c">Open the dashboard</a></p>` : ""}
</div>`;
}

function reportJob(kind: Kind): TaskHandler {
  return async (ctx) => {
    const now = ctx.now();
    const end = dubaiToday(now), start = kind === "daily" ? end : addDays(end, -6);
    const data = await gatherReportData(ctx.db, kind, now);

    let summary: Summary, model: string | null = null, cost = 0;
    try {
      const client = claudeClient(ctx.env, ctx.fetch);
      const { data: budget } = await ctx.db.rpc("ai_budget_status");
      const b = (budget ?? {}) as { spent_usd: number; budget_usd: number };
      if (Number(b.spent_usd) >= Number(b.budget_usd)) throw new AiConfigError("the monthly AI budget is used up");
      const response = await client.beta.messages.parse({
        model: MODEL, max_tokens: 8000, betas: [FALLBACK_BETA], fallbacks: "default",
        output_config: { effort: "medium", format: betaZodOutputFormat(SummarySchema) },
        system: REPORT_SYSTEM,
        messages: [{ role: "user", content: `${kind === "daily" ? "Daily" : "Weekly"} report for ${start}${start !== end ? ` to ${end}` : ""}. Figures:\n${JSON.stringify(data)}` }],
      }, { signal: ctx.signal });
      cost = costOf(response.model, response.usage);
      model = response.model;
      if (!ctx.dryRun) await recordAiUsage(ctx.db, "report", totalTokens(response.usage), cost);
      if (!response.parsed_output) throw new Error(`no summary (${response.stop_reason})`);
      summary = response.parsed_output;
    } catch (e) {
      if (!(e instanceof AiConfigError) && ctx.signal.aborted) throw e;
      summary = { headline: `AI summary unavailable: ${(e as Error).message}. The figures are saved with the report.`, highlights: [], concerns: [], actions: [] };
    }

    if (ctx.dryRun) return { status: "succeeded", counts: { model }, summary: `Dry run: ${summary.headline}` };
    const { data: saved, error } = await ctx.db.from("seo_reports").upsert(
      { period_type: kind, period_start: start, period_end: end, data, summary, model, cost_usd: cost },
      { onConflict: "company_id,period_type,period_start" }).select("id").single();
    if (error) throw new Error(`Could not save the report: ${error.message}`);

    // email: recipients from Settings (or NOTIFY_EMAIL_TO), only if this report type is enabled and Resend is configured
    const { data: s } = await ctx.db.from("seo_settings").select("report_recipients, daily_report_enabled, weekly_report_enabled").eq("company_id", COMPANY_ID).maybeSingle();
    const enabled = kind === "daily" ? s?.daily_report_enabled : s?.weekly_report_enabled;
    const to = (s?.report_recipients?.length ? s.report_recipients : (ctx.env.NOTIFY_EMAIL_TO ?? "").split(/[,\s]+/).filter(Boolean)) as string[];
    let delivery: Record<string, unknown> = { emailed: false };
    if (enabled && to.length && ctx.env.RESEND_API_KEY && ctx.env.NOTIFY_EMAIL_FROM) {
      try {
        await sendEmail(ctx, to, `SEO ${kind} report: ${summary.headline}`.slice(0, 180), reportEmailHtml(kind, { start, end }, summary, ctx.env.APP_URL));
        delivery = { emailed: true, to };
      } catch (e) { delivery = { emailed: false, error: (e as Error).message }; }
    } else {
      delivery = { emailed: false, reason: !enabled ? "disabled in Settings" : !to.length ? "no recipients" : "Resend not configured" };
    }
    await ctx.db.from("seo_reports").update({ delivery, delivered_at: delivery.emailed ? new Date().toISOString() : null }).eq("id", saved.id);
    return {
      status: model ? "succeeded" : "partial",
      counts: { emailed: delivery.emailed, cost_usd: Math.round(cost * 10000) / 10000 },
      errors: model ? [] : [{ message: summary.headline }],
      summary: `${kind} report saved${delivery.emailed ? " and emailed" : ""}: ${summary.headline}`.slice(0, 300),
    };
  };
}

export const reportDaily = reportJob("daily");
export const reportWeekly = reportJob("weekly");

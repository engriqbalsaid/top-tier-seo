import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleCheck, CircleX } from "lucide-react";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { generateDraft } from "@/app/actions/ai";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { DraftView, type DraftRow } from "@/components/draft-view";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { CONTENT_CHECKS } from "@/lib/content-checks";
import { ctr, fmtInt, fmtPct, fmtPos } from "@/lib/format";
import { periodRange } from "@/lib/periods";

export const metadata: Metadata = { title: "Content: page" };

interface Q { query: string; clicks: number; impressions: number; avg_position: number | null; in_title: boolean; in_h1: boolean; in_text: boolean }

const Yes = ({ ok }: { ok: boolean }) => ok ? <CircleCheck className="inline size-4 text-success" aria-label="yes" /> : <CircleX className="inline size-4 text-ink-300" aria-label="no" />;

export default async function ContentDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const { data: page } = await supabase.from("seo_pages")
    .select("id, url, path, locale, page_type, title, meta_description, h1, word_count, alternate_page_id, last_audited_at").eq("id", id).maybeSingle();
  if (!page) notFound();
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const { from, to } = last ? periodRange("3m", last) : { from: "2000-01-01", to: "2000-01-01" };
  const [{ data: scores }, { data: queries }, { data: headings }, { data: inbound }, { data: drafts }] = await Promise.all([
    supabase.rpc("content_scores", { p_from: from, p_to: to }),
    supabase.rpc("content_page_queries", { p_page_id: id, p_from: from, p_to: to }),
    supabase.from("page_content").select("headings").eq("page_id", id).maybeSingle(),
    supabase.from("page_links").select("source_page_id").eq("target_page_id", id),
    supabase.from("content_drafts").select("id, page_id, status, focus_query, rationale, en, ar, model, cost_usd, created_at")
      .eq("page_id", id).order("created_at", { ascending: false }).limit(5),
  ]);
  const aiReady = Boolean(process.env.ANTHROPIC_API_KEY);
  const s = ((scores ?? []) as { page_id: string; score: number; failed: string[]; clicks: number; impressions: number; avg_position: number | null }[]).find((x) => x.page_id === id);
  const qs = (queries ?? []) as Q[];
  const striking = qs.filter((q) => q.avg_position != null && Number(q.avg_position) >= 4 && Number(q.avg_position) <= 20 && !q.in_text);
  const hs = ((headings?.headings ?? []) as { level: number; text: string }[]);

  return (
    <>
      <p className="mb-2 text-sm"><Link href="/content" className="text-red-700 hover:underline">← Content optimisation</Link></p>
      <PageHeader title={page.path} description={`${page.locale === "ar" ? "Arabic" : "English"} ${page.page_type.replace("_", " ")} page · Search Console data for ${from} – ${to}`} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Content score" value={s ? `${s.score} / 100` : "–"} hint={s ? `${s.failed.length} check(s) to improve` : "not audited yet"} />
        <Stat label="Impressions · clicks" value={s ? `${fmtInt(s.impressions)} · ${fmtInt(s.clicks)}` : "–"} hint={s ? `CTR ${fmtPct(ctr(Number(s.clicks), Number(s.impressions)))}` : undefined} />
        <Stat label="Average position" value={fmtPos(s?.avg_position)} />
        <Stat label="Words · internal links in" value={`${fmtInt(page.word_count)} · ${new Set((inbound ?? []).map((l) => l.source_page_id)).size}`} />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title="What to improve" description="Most valuable first" />
          <CardBody>
            {!s ? <EmptyState title="Not audited yet">Run the technical audit job to check this page.</EmptyState> : !s.failed.length ? <EmptyState title="All checks pass" /> : (
              <ul className="space-y-3">
                {s.failed.map((c) => (
                  <li key={c}><p className="text-sm font-medium text-ink-900">{CONTENT_CHECKS[c]?.label ?? c}</p><p className="text-xs text-ink-600">{CONTENT_CHECKS[c]?.fix}</p></li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Current page" action={<a href={page.url} target="_blank" rel="noreferrer" className="text-sm font-medium text-red-700 hover:underline">Open</a>} />
          <CardBody className="space-y-3 text-sm" dir="auto">
            <div><p className="text-xs uppercase tracking-wide text-ink-500">Title ({page.title?.length ?? 0})</p><p className="text-ink-900">{page.title ?? "–"}</p></div>
            <div><p className="text-xs uppercase tracking-wide text-ink-500">Meta description ({page.meta_description?.length ?? 0})</p><p className="text-ink-900">{page.meta_description ?? "–"}</p></div>
            <div><p className="text-xs uppercase tracking-wide text-ink-500">H1</p><p className="text-ink-900">{page.h1 ?? "–"}</p></div>
            {hs.length > 0 && (
              <details><summary className="cursor-pointer text-xs uppercase tracking-wide text-ink-500">Headings ({hs.length})</summary>
                <ul className="mt-1 space-y-0.5 text-xs text-ink-700">{hs.map((h, i) => <li key={i} className={h.level === 3 ? "ps-4" : ""}>{h.text}</li>)}</ul></details>
            )}
            {!page.alternate_page_id && <Badge tone="warning">no {page.locale === "en" ? "Arabic" : "English"} version linked</Badge>}
          </CardBody>
        </Card>
      </div>

      <section className="mt-6 space-y-4" aria-labelledby="drafts-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="drafts-heading" className="text-sm font-semibold text-ink-900">AI improvement drafts (English + Arabic)</h2>
            <p className="max-w-2xl text-sm text-ink-500">Claude rewrites the title, meta description, H1 and intro, and suggests sections and FAQs for the searches the page misses. Nothing is published.</p>
          </div>
          {canEdit && aiReady && (
            <ActionForm action={generateDraft} className="flex max-w-xs flex-col items-end gap-1">
              <input type="hidden" name="page_id" value={page.id} />
              <SubmitButton pendingText="Writing… (about a minute)">{drafts?.length ? "Write a new draft" : "Write improvement draft"}</SubmitButton>
            </ActionForm>
          )}
          {canEdit && !aiReady && <p className="text-xs text-ink-500">Add ANTHROPIC_API_KEY to the server to write drafts.</p>}
        </div>
        {(drafts ?? []).map((d) => <DraftView key={d.id} d={d as unknown as DraftRow} canEdit={canEdit} />)}
      </section>

      {striking.length > 0 && (
        <Card className="mt-6">
          <CardHeader title="Near page 1, but not covered on the page" description="These searches already show this page at positions 4–20, but some of their words are missing from the text. Covering them is often the fastest way to page 1." />
          <CardBody><ul className="flex flex-wrap gap-2">{striking.map((q) => <li key={q.query}><Badge tone="brand"><bdi>{q.query}</bdi> · pos. {fmtPos(q.avg_position)} · {fmtInt(q.impressions)} impr.</Badge></li>)}</ul></CardBody>
        </Card>
      )}

      <Card className="mt-6">
        <CardHeader title="Searches this page appears for" description="Whether each query appears in the title, the H1 and the page text" />
        <CardBody className="overflow-x-auto p-0">
          {!qs.length ? <div className="p-5"><EmptyState title="No query data for this page yet" /></div> : (
            <table className="w-full min-w-[640px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>{["Query", "Clicks", "Impr.", "Pos.", "Title", "H1", "Text"].map((h, i) => <th key={h} className={`px-3 py-2.5 font-medium ${i ? "text-end" : "text-start"}`}>{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {qs.map((q) => (
                  <tr key={q.query}>
                    <td className="px-3 py-2 text-ink-900"><bdi>{q.query}</bdi></td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtInt(q.clicks)}</td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtInt(q.impressions)}</td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtPos(q.avg_position)}</td>
                    <td className="px-3 py-2 text-end"><Yes ok={q.in_title} /></td>
                    <td className="px-3 py-2 text-end"><Yes ok={q.in_h1} /></td>
                    <td className="px-3 py-2 text-end"><Yes ok={q.in_text} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardBody>
      </Card>
    </>
  );
}

import Link from "next/link";
import { setDraftStatus, writeDraftFinalCopy } from "@/app/actions/ai";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { Badge, Card, CardBody, CardHeader } from "@/components/ui";
import { formatDubai } from "@/lib/utils";

export interface DraftLanguage {
  title: string;
  meta_description: string;
  h1: string;
  intro: string;
  /** summary: the brief; paragraphs: the finished copy, once "Write final copy" has run */
  sections: { heading: string; summary: string; paragraphs?: string[] }[];
  faqs: { question: string; answer: string }[];
}
export interface DraftRow {
  id: string; page_id: string; status: string; focus_query: string | null; rationale: string;
  en: DraftLanguage; ar: DraftLanguage; model: string | null; cost_usd: number; created_at: string;
}

function Length({ s, lo, hi }: { s: string; lo: number; hi: number }) {
  const off = s.length < lo || s.length > hi;
  return <span className={off ? "text-warning" : "text-ink-400"}> ({s.length}{off ? `, aim for ${lo}–${hi}` : ""})</span>;
}

/** Text with unfilled [placeholders] and "..." marked, so they are easy to spot. */
function Marked({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]*\]|\.\.\.|…)/);
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i} className="rounded bg-amber-100 px-0.5 text-amber-900">{p}</mark> : p))}</>;
}

export const needsFinalCopy = (d: DraftLanguage) => d.sections.some((s) => !s.paragraphs?.length);

function Lang({ d, rtl, label }: { d: DraftLanguage; rtl?: boolean; label: string }) {
  return (
    <div dir={rtl ? "rtl" : "ltr"} lang={rtl ? "ar" : "en"} className="space-y-3 text-sm">
      <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">{label}</p>
      <div><p className="text-xs text-ink-500">Title<Length s={d.title} lo={30} hi={60} /></p><p className="font-medium text-ink-950"><Marked text={d.title} /></p></div>
      <div><p className="text-xs text-ink-500">Meta description<Length s={d.meta_description} lo={120} hi={160} /></p><p className="text-ink-900"><Marked text={d.meta_description} /></p></div>
      <div><p className="text-xs text-ink-500">H1</p><p className="text-ink-900"><Marked text={d.h1} /></p></div>
      <div><p className="text-xs text-ink-500">Intro</p><p className="whitespace-pre-line text-ink-800"><Marked text={d.intro} /></p></div>
      {d.sections.length > 0 && (
        <div>
          <p className="text-xs text-ink-500">Sections to add{needsFinalCopy(d) ? " (briefs; use “Write final copy” for the finished text)" : ""}</p>
          <ul className="mt-1 space-y-3">
            {d.sections.map((s, i) => (
              <li key={i}>
                <p className="font-medium text-ink-900"><Marked text={s.heading} /></p>
                {s.paragraphs?.length ? (
                  <div className="mt-1 space-y-2 text-ink-800">{s.paragraphs.map((p, j) => <p key={j}><Marked text={p} /></p>)}</div>
                ) : <p className="text-ink-600"><span className="text-xs text-ink-500">Brief: </span>{s.summary}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {d.faqs.length > 0 && (
        <div>
          <p className="text-xs text-ink-500">FAQs</p>
          <dl className="mt-1 space-y-2">
            {d.faqs.map((f, i) => <div key={i}><dt className="font-medium text-ink-900"><Marked text={f.question} /></dt><dd className="text-ink-700"><Marked text={f.answer} /></dd></div>)}
          </dl>
        </div>
      )}
    </div>
  );
}

function StatusButton({ id, status, label, ghost }: { id: string; status: string; label: string; ghost?: boolean }) {
  return (
    <ActionForm action={setDraftStatus} hideSuccess>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="status" value={status} />
      <SubmitButton variant={ghost ? "ghost" : "secondary"} className="h-8 px-3 text-xs">{label}</SubmitButton>
    </ActionForm>
  );
}

export function DraftView({ d, canEdit }: { d: DraftRow; canEdit: boolean }) {
  const hasSections = d.en.sections.length > 0 && d.ar.sections.length > 0;
  const missingCopy = needsFinalCopy(d.en) || needsFinalCopy(d.ar);
  const tone = d.status === "ready" ? "success" : d.status === "discarded" ? "neutral" : "warning";
  return (
    <Card className={d.status === "discarded" ? "opacity-60" : undefined}>
      <CardHeader
        title={
          <span className="inline-flex items-center gap-2">
            Draft · {formatDubai(d.created_at)}
            <Badge tone={tone}>{d.status === "ready" ? "ready for review" : d.status}</Badge>
          </span>
        }
        description={`Focus query: ${d.focus_query ?? "–"} · ${d.model ?? "AI"} · $${Number(d.cost_usd).toFixed(3)}`}
        action={canEdit ? (
          <div className="flex gap-2">
            {d.status !== "discarded" && (
              <Link href={`/approvals?new=${d.page_id}&draft=${d.id}`} className="inline-flex h-8 items-center rounded-lg bg-ink-900 px-3 text-xs font-medium text-white hover:bg-ink-800">
                Propose this change
              </Link>
            )}
            {d.status !== "discarded" && hasSections && (
              <ActionForm action={writeDraftFinalCopy}>
                <input type="hidden" name="id" value={d.id} />
                <SubmitButton variant={missingCopy ? "secondary" : "ghost"} className="h-8 px-3 text-xs" pendingText="Writing… (about a minute)">
                  {missingCopy ? "Write final copy" : "Rewrite final copy"}
                </SubmitButton>
              </ActionForm>
            )}
            {d.status === "draft" && <StatusButton id={d.id} status="ready" label="Ready for review" />}
            {d.status !== "discarded" && <StatusButton id={d.id} status="discarded" label="Discard" ghost />}
            {d.status !== "draft" && <StatusButton id={d.id} status="draft" label="Back to draft" ghost />}
          </div>
        ) : undefined}
      />
      <CardBody>
        <p className="mb-4 rounded-lg bg-ink-50 px-3 py-2 text-sm text-ink-700">{d.rationale}</p>
        <div className="grid gap-6 lg:grid-cols-2">
          <Lang d={d.en} label="English" />
          <Lang d={d.ar} rtl label="العربية · Arabic" />
        </div>
        <p className="mt-4 text-xs text-ink-500">
          Check facts, prices and any <mark className="rounded bg-amber-100 px-0.5 text-amber-900">[placeholders]</mark> before use. This draft changes nothing on the website. &ldquo;Propose this change&rdquo; opens a change request with the title, description, H1 and, on service and sub-service pages, the intro, sections and FAQs; you choose which parts to include and fill in every placeholder. After an admin approves it, it becomes a pull request on the website for review.
        </p>
      </CardBody>
    </Card>
  );
}

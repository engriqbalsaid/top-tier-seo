import type { Metadata } from "next";
import Link from "next/link";
import { ExternalLink, GitPullRequest } from "lucide-react";
import { checkChangeRequestsNow, createChangeRequest, setChangeRequestStatus, updateChangeRequest } from "@/app/actions/approvals";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { ChangeFields } from "@/components/change-fields";
import { Badge, Card, CardBody, CardHeader, EmptyState, Label, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import type { LinkChange } from "@/lib/changes/links";
import type { ConsolidateChange } from "@/lib/seo/url-clusters";
import { bodyAllowedFor, formFromChange, formFromDraft, formFromPages, unfilledParts, type ChangeFormValues, type DraftLang } from "@/lib/changes/form";
import { metaWarnings, type MetaChange } from "@/lib/changes/meta";
import { AUTOMATION_USER } from "@/lib/automation/constants";
import { changeProblems } from "@/lib/changes/problems";
import type { PublishProfile } from "@/lib/changes/profiles";
import { sitePublishProfile } from "@/lib/site";
import { cn, formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "Approval center" };

const STATUS: Record<string, { label: string; tone: "neutral" | "warning" | "brand" | "success" | "error" }> = {
  draft: { label: "draft", tone: "neutral" },
  pending_approval: { label: "waiting for approval", tone: "warning" },
  approved: { label: "approved · opening PR", tone: "brand" },
  pr_opened: { label: "pull request open", tone: "brand" },
  merged: { label: "merged · checking live", tone: "brand" },
  verified: { label: "live and verified", tone: "success" },
  rejected: { label: "rejected", tone: "error" },
  failed: { label: "failed", tone: "error" },
  closed: { label: "closed", tone: "neutral" },
};
const TABS = [
  { key: "pending", label: "Waiting for approval", statuses: ["pending_approval"] },
  { key: "progress", label: "In progress", statuses: ["approved", "pr_opened", "merged"] },
  { key: "drafts", label: "Drafts", statuses: ["draft"] },
  { key: "done", label: "Live", statuses: ["verified"] },
  { key: "closed", label: "Closed", statuses: ["rejected", "failed", "closed"] },
] as const;

interface Cr {
  id: string; kind: string; status: string; title: string; reason: string; changes: MetaChange[]; source: string; created_by: string; created_at: string;
  updated_at: string; approved_by: string | null; approved_at: string | null; pr_number: number | null; pr_url: string | null; error: string | null;
  last_check: { results?: { url: string; locale?: string; title?: string; anchor?: string; description?: string; ok?: boolean; http_status?: number; error?: string; missing?: string[] }[];
    skipped?: { suggestion_id: string; problem: string }[] } | null;
  last_check_at: string | null; page_id: string | null; content_draft_id: string | null;
}

const textareaClass = "w-full rounded-lg border border-ink-200 px-3 py-2 text-sm focus:border-red-600 focus:outline-none focus:ring-2 focus:ring-red-100";

function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, tone: "neutral" as const };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** The rows of a page change's review table: title, description, H1 and the page copy it adds. */
function changeRows(c: MetaChange): { field: string; now: string; proposed: React.ReactNode; length?: number }[] {
  const p = c.proposed;
  return [
    { field: "Title", now: c.current.title, proposed: p.title, length: p.title.length },
    { field: "Description", now: c.current.description, proposed: p.description, length: p.description.length },
    ...(p.h1 !== undefined ? [{ field: "H1", now: c.current.h1 ?? "", proposed: p.h1, length: p.h1.length }] : []),
    ...(p.intro ? [{ field: "Intro", now: "the page's own intro", proposed: <div className="space-y-2">{p.intro.map((x, i) => <p key={i}>{x}</p>)}</div> }] : []),
    ...(p.sections ?? []).map((x, i) => ({ field: `New section ${i + 1}`, now: "", proposed: (
      <div className="space-y-2"><p className="font-semibold">{x.heading}</p>{x.paragraphs.map((y, j) => <p key={j}>{y}</p>)}</div>
    ) })),
    ...(p.faqs ?? []).map((f, i) => ({ field: `New FAQ ${i + 1}`, now: "", proposed: <div><p className="font-semibold">{f.question}</p><p>{f.answer}</p></div> })),
  ];
}

/** The links an internal-link change adds, and any the pull request could not place automatically. */
function LinkTable({ changes, skipped }: { changes: LinkChange[]; skipped: { suggestion_id: string; problem: string }[] }) {
  const why = new Map(skipped.map((s) => [s.suggestion_id, s.problem]));
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-sm">
        <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
          <tr><th className="px-3 py-2 text-start font-medium">On page</th><th className="px-3 py-2 text-start font-medium">Link this text</th><th className="px-3 py-2 text-start font-medium">To</th></tr>
        </thead>
        <tbody className="divide-y divide-ink-100 align-top">
          {changes.map((c) => (
            <tr key={c.suggestion_id}>
              <td className="px-3 py-2">
                <Badge className="me-1">{c.locale.toUpperCase()}</Badge>
                <a href={c.source_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-ink-900 hover:text-red-700" dir="auto">
                  <bdi className="max-w-[14rem] truncate">{c.source_path}</bdi><ExternalLink className="size-3" aria-hidden />
                </a>
              </td>
              <td className="px-3 py-2" dir={c.locale === "ar" ? "rtl" : "ltr"}>
                <Badge tone="brand"><bdi>{c.anchor}</bdi></Badge>
                <p className="mt-1 text-xs text-ink-500" dir="auto">{c.context}</p>
                {why.has(c.suggestion_id) && <p className="mt-1 text-xs text-warning">Not added automatically: {why.get(c.suggestion_id)}. Add it by hand.</p>}
              </td>
              <td className="px-3 py-2 text-ink-900" dir="auto"><bdi>{c.target_path}</bdi></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-ink-500">Only links are added; the wording on the page stays exactly the same. For English pages, the paragraph&apos;s Arabic translation is kept.</p>
    </div>
  );
}

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, user, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor"), isAdmin = roleAtLeast(profile?.role, "admin");
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" && /^[0-9a-f-]{36}$/i.test(sp[k] as string) ? (sp[k] as string) : null);
  const selectedId = str("cr"), newPage = str("new"), fromDraft = str("draft");
  const onlyLang = sp.lang === "en" || sp.lang === "ar" ? sp.lang : null;
  // how this website takes changes: English + Arabic with H1 and page copy (Top Tier), or one English page's title and description
  const pub = await sitePublishProfile();
  const englishOnly = !pub.bilingual;

  const { data: all } = await supabase.from("change_requests")
    .select("id, kind, status, title, reason, changes, source, created_by, created_at, updated_at, approved_by, approved_at, pr_number, pr_url, error, last_check, last_check_at, page_id, content_draft_id")
    .order("updated_at", { ascending: false }).limit(300);
  const crs = (all ?? []) as Cr[];
  const selected = selectedId ? crs.find((c) => c.id === selectedId) ?? null : null;
  const tab = TABS.find((t) => t.key === sp.tab) ?? (selected ? TABS.find((t) => (t.statuses as readonly string[]).includes(selected.status))! : TABS[0]);
  const list = crs.filter((c) => (tab.statuses as readonly string[]).includes(c.status));

  const [{ data: events }, { data: people }, newCtx] = await Promise.all([
    selected ? supabase.from("approval_events").select("from_status, to_status, actor_type, actor_id, note, created_at").eq("change_request_id", selected.id).order("created_at")
      : Promise.resolve({ data: [] }),
    supabase.from("profiles").select("id, email, full_name"),
    newPage && canEdit ? loadNewContext(supabase, newPage, fromDraft, onlyLang, pub) : Promise.resolve(null),
  ]);
  const who = (id: string | null) => { if (id === AUTOMATION_USER) return "Automation"; const p = (people ?? []).find((x) => x.id === id); return p?.full_name || p?.email || "someone"; };
  const editValues = selected && selected.status === "draft" && canEdit && selected.page_id && selected.kind === "meta"
    ? await loadEditValues(supabase, selected.changes, pub) : null;
  const { data: enPages } = canEdit && !newPage && !selected
    ? await (() => {
      const q = supabase.from("seo_pages").select("id, path").eq("locale", "en").eq("in_sitemap", true).is("removed_at", null);
      // on the bilingual site only pages with a linked Arabic version can change
      return (englishOnly ? q : q.not("alternate_page_id", "is", null)).order("path").limit(2000);
    })()
    : { data: null };

  return (
    <>
      <PageHeader title="Approval center"
        description="Proposed website changes. Nothing reaches the website until an admin approves it here AND someone merges the pull request on GitHub; the dashboard then checks the live pages."
        action={isAdmin ? (
          <ActionForm action={checkChangeRequestsNow} className="flex flex-col items-end gap-1">
            <SubmitButton variant="secondary" pendingText="Starting…">Check pull requests now</SubmitButton>
          </ActionForm>
        ) : undefined} />

      <div className="grid gap-6 xl:grid-cols-[22rem_1fr]">
        <div className="space-y-3">
          <nav aria-label="Change request lists" className="flex flex-wrap gap-1">
            {TABS.map((t) => {
              const n = crs.filter((c) => (t.statuses as readonly string[]).includes(c.status)).length;
              return (
                <Link key={t.key} href={`/approvals?tab=${t.key}`} aria-current={t.key === tab.key ? "page" : undefined}
                  className={cn("rounded-full px-3 py-1 text-xs font-medium", t.key === tab.key ? "bg-ink-900 text-white" : "bg-white text-ink-700 ring-1 ring-ink-200 hover:bg-ink-100")}>
                  {t.label} <span className="tabular-nums opacity-70">{n}</span>
                </Link>
              );
            })}
          </nav>
          {canEdit && <Link href="/approvals?new=pick" className="block rounded-lg border border-dashed border-ink-300 px-3 py-2 text-center text-sm font-medium text-ink-700 hover:bg-white">+ New page change</Link>}
          <ul className="space-y-1">
            {!list.length && <li><EmptyState title="Nothing here" /></li>}
            {list.map((c) => (
              <li key={c.id}>
                <Link href={`/approvals?cr=${c.id}`} className={cn("block rounded-lg px-3 py-2", c.id === selected?.id ? "bg-ink-200" : "hover:bg-ink-100")}>
                  <p className="truncate text-sm font-medium text-ink-900" dir="auto">{c.title}</p>
                  <p className="mt-0.5 flex items-center gap-2 text-xs text-ink-500"><StatusBadge status={c.status} />{formatDubai(c.updated_at)}</p>
                </Link>
              </li>
            ))}
          </ul>
        </div>

        <div className="min-w-0 space-y-6">
          {sp.new === "pick" && canEdit && (
            <Card>
              <CardHeader title="New change: choose a page" description="English pages with a linked Arabic version. Change one language or both; the other keeps what it shows now." />
              <CardBody>
                <form action="/approvals" className="flex flex-wrap items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <Label htmlFor="new">Page</Label>
                    <select id="new" name="new" required className={textareaClass}>
                      {(enPages ?? []).map((p) => <option key={p.id} value={p.id}>{p.path}</option>)}
                    </select>
                  </div>
                  <button type="submit" className="h-10 rounded-lg bg-ink-900 px-4 text-sm font-medium text-white hover:bg-ink-800">Continue</button>
                </form>
                <p className="mt-3 text-xs text-ink-500">Tip: on a Content optimisation page, write an AI draft and use &ldquo;Propose this change&rdquo; to start from it.</p>
              </CardBody>
            </Card>
          )}

          {newCtx && ("error" in newCtx ? (
            <Card><CardBody><p className="text-sm text-error">{newCtx.error}</p></CardBody></Card>
          ) : (
            <Card>
              <CardHeader title={`New change: ${newCtx.en.path}`} description={newCtx.fromDraft
                ? (onlyLang ? `Pre-filled from the AI draft for the ${onlyLang === "en" ? "English" : "Arabic"} page; the ${onlyLang === "en" ? "Arabic" : "English"} page keeps what it shows now. Check every word before submitting.`
                  : "Pre-filled from the AI draft. Check every word before submitting.")
                : "Pre-filled with what the pages show now."} />
              <CardBody>
                <ActionForm action={createChangeRequest} className="space-y-5">
                  <input type="hidden" name="page_id" value={newCtx.en.id} />
                  {newCtx.fromDraft && <input type="hidden" name="content_draft_id" value={newCtx.fromDraft} />}
                  <p className="text-xs text-ink-500">Now: <bdi>{newCtx.en.title ?? "–"}</bdi>{!englishOnly && <> · <bdi>{newCtx.ar.title ?? "–"}</bdi></>}</p>
                  <Unfilled v={newCtx.values} />
                  <ChangeFields v={newCtx.values} brandSuffix={pub.brandSuffix.en} englishOnly={englishOnly} />
                  <div>
                    <Label htmlFor="reason">Why (shown to the approver and in the pull request)</Label>
                    <textarea id="reason" name="reason" rows={2} defaultValue={newCtx.reason} maxLength={4000} className={textareaClass} />
                  </div>
                  <SubmitButton pendingText="Saving…">Save as draft</SubmitButton>
                </ActionForm>
              </CardBody>
            </Card>
          ))}

          {selected && (
            <>
              <Card>
                <CardHeader
                  title={<span className="inline-flex flex-wrap items-center gap-2" dir="auto">{selected.title} <StatusBadge status={selected.status} /></span>}
                  description={`Created by ${who(selected.created_by)} ${formatDubai(selected.created_at)}${selected.source === "content_draft" ? " from an AI draft" : selected.created_by === AUTOMATION_USER ? " (written automatically)" : selected.source === "ai" ? " by the AI assistant" : ""}${selected.approved_at ? ` · approved by ${selected.approved_by ? who(selected.approved_by) : "Automation"} ${formatDubai(selected.approved_at)}` : ""}`}
                  action={selected.pr_url ? (
                    <a href={selected.pr_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm font-medium text-red-700 hover:underline">
                      <GitPullRequest className="size-4" aria-hidden />#{selected.pr_number}
                    </a>
                  ) : undefined} />
                <CardBody className="space-y-4">
                  {selected.reason && <p className="rounded-lg bg-ink-50 px-3 py-2 text-sm text-ink-700" dir="auto">{selected.reason}</p>}
                  {selected.error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-error">{selected.error}</p>}
                  {selected.kind === "consolidate" ? (
                    <ConsolidateTable changes={selected.changes as unknown as ConsolidateChange[]} skipped={(selected.last_check?.skipped ?? []) as unknown as { from_path: string; problem: string }[]} />
                  ) : selected.kind === "internal_link" ? (
                    <LinkTable changes={selected.changes as unknown as LinkChange[]} skipped={selected.last_check?.skipped ?? []} />
                  ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[640px] text-sm">
                      <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                        <tr><th className="px-3 py-2 text-start font-medium">Page</th><th className="px-3 py-2 text-start font-medium">Field</th><th className="px-3 py-2 text-start font-medium">Now</th><th className="px-3 py-2 text-start font-medium">Proposed</th></tr>
                      </thead>
                      <tbody className="divide-y divide-ink-100 align-top">
                        {selected.changes.flatMap((c) => { const rows = changeRows(c); return rows.map((r, i) => (
                          <tr key={`${c.page_id}-${r.field}`}>
                            {i === 0 && (
                              <td rowSpan={rows.length} className="px-3 py-2">
                                <Badge className="me-1">{c.locale.toUpperCase()}</Badge>
                                <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-ink-900 hover:text-red-700" dir="auto">
                                  <bdi className="max-w-[14rem] truncate">{c.path}</bdi><ExternalLink className="size-3" aria-hidden />
                                </a>
                              </td>
                            )}
                            <td className="px-3 py-2 text-xs text-ink-500">{r.field}</td>
                            <td className={cn("px-3 py-2 text-ink-500", r.length !== undefined && "line-through decoration-ink-300")} dir={c.locale === "ar" ? "rtl" : "ltr"}>{r.now || "–"}</td>
                            <td className="px-3 py-2 text-ink-950" dir={c.locale === "ar" ? "rtl" : "ltr"}>
                              {r.proposed} {r.length !== undefined && <span className="text-xs text-ink-400">({r.length})</span>}
                            </td>
                          </tr>
                        )); })}
                      </tbody>
                    </table>
                  </div>
                  )}
                  {[...changeProblems(selected.kind, selected.changes, pub).map((m) => ["error", m] as const),
                    ...(selected.kind === "meta" ? metaWarnings(selected.changes, pub) : []).map((m) => ["warning", m] as const)].map(([tone, m]) => (
                    <p key={m} className={cn("text-xs", tone === "error" ? "text-error" : "text-warning")}>{m}</p>
                  ))}
                  {selected.last_check?.results && (
                    <div className="rounded-lg border border-ink-100 p-3 text-xs">
                      <p className="font-medium text-ink-700">Live check {formatDubai(selected.last_check_at)}</p>
                      <ul className="mt-1 space-y-1">
                        {selected.last_check.results.map((r) => (
                          <li key={r.url} className={r.ok ? "text-success" : "text-ink-600"} dir="auto">
                            {r.ok ? "✓" : "…"} <bdi>{r.url}</bdi>: {r.error ?? (r.http_status ? `HTTP ${r.http_status}` : r.anchor ? <>link “<bdi>{r.anchor}</bdi>” {r.ok ? "is live" : "not live yet"}</> : <bdi>{r.title}</bdi>)}
                            {!!r.missing?.length && <span className="block text-ink-500">Page copy not live yet: {r.missing.join(", ")}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* actions */}
                  <div className="flex flex-wrap items-start gap-3 border-t border-ink-100 pt-4">
                    {selected.status === "draft" && canEdit && (
                      <>
                        <ActionForm action={setChangeRequestStatus}><input type="hidden" name="id" value={selected.id} /><input type="hidden" name="status" value="pending_approval" />
                          <SubmitButton>Submit for approval</SubmitButton></ActionForm>
                        <ActionForm action={setChangeRequestStatus}><input type="hidden" name="id" value={selected.id} /><input type="hidden" name="status" value="closed" />
                          <SubmitButton variant="ghost">Close</SubmitButton></ActionForm>
                      </>
                    )}
                    {selected.status === "pending_approval" && isAdmin && (
                      <ActionForm action={setChangeRequestStatus} className="flex w-full flex-col gap-2">
                        <input type="hidden" name="id" value={selected.id} />
                        <Label htmlFor="note">Note (required to reject)</Label>
                        <textarea id="note" name="note" rows={2} maxLength={2000} className={textareaClass} />
                        <div className="flex flex-wrap gap-2">
                          <SubmitButton name="status" value="approved" pendingText="Approving…" disabled={changeProblems(selected.kind, selected.changes, pub).length > 0}>
                            Approve and open pull request
                          </SubmitButton>
                          <SubmitButton name="status" value="rejected" variant="danger">Reject</SubmitButton>
                        </div>
                        {selected.created_by === user.id && <p className="text-xs text-warning">You created this change; if there is another admin, they must approve it.</p>}
                        <p className="text-xs text-ink-500">Approving opens a pull request on top-tier. The website only changes when someone merges it on GitHub.</p>
                      </ActionForm>
                    )}
                    {selected.status === "pending_approval" && canEdit && (
                      <ActionForm action={setChangeRequestStatus}><input type="hidden" name="id" value={selected.id} /><input type="hidden" name="status" value="draft" />
                        <SubmitButton variant="ghost">Withdraw to draft</SubmitButton></ActionForm>
                    )}
                    {(selected.status === "rejected" || selected.status === "failed") && canEdit && (
                      <>
                        <ActionForm action={setChangeRequestStatus}><input type="hidden" name="id" value={selected.id} /><input type="hidden" name="status" value="draft" />
                          <SubmitButton variant="secondary">Back to draft</SubmitButton></ActionForm>
                        <ActionForm action={setChangeRequestStatus}><input type="hidden" name="id" value={selected.id} /><input type="hidden" name="status" value="closed" />
                          <SubmitButton variant="ghost">Close</SubmitButton></ActionForm>
                        {selected.kind === "internal_link" && (
                          <p className="basis-full text-xs text-ink-500">Closing gives these suggestions back to Internal linking; the next Refresh keeps only links the website can take.</p>
                        )}
                      </>
                    )}
                    {selected.status === "pr_opened" && <p className="text-sm text-ink-600">Waiting for someone to review and merge <a href={selected.pr_url ?? "#"} target="_blank" rel="noreferrer" className="font-medium text-red-700 hover:underline">pull request #{selected.pr_number}</a> on GitHub.</p>}
                  </div>
                </CardBody>
              </Card>

              {selected.status === "draft" && canEdit && selected.page_id && selected.kind === "meta" && editValues && (
                <Card>
                  <CardHeader title="Edit draft" />
                  <CardBody>
                    <ActionForm action={updateChangeRequest} className="space-y-5">
                      <input type="hidden" name="id" value={selected.id} />
                      <input type="hidden" name="page_id" value={selected.page_id} />
                      <Unfilled v={editValues!} />
                      <ChangeFields v={editValues!} idPrefix="edit-" brandSuffix={pub.brandSuffix.en} englishOnly={englishOnly} />
                      <div>
                        <Label htmlFor="reason-edit">Why</Label>
                        <textarea id="reason-edit" name="reason" rows={2} defaultValue={selected.reason} maxLength={4000} className={textareaClass} />
                      </div>
                      <SubmitButton variant="secondary" pendingText="Saving…">Save draft</SubmitButton>
                    </ActionForm>
                  </CardBody>
                </Card>
              )}

              <Card>
                <CardHeader title="History" description="Every step, kept permanently" />
                <CardBody>
                  <ol className="space-y-2 text-sm">
                    {(events ?? []).map((e, i) => (
                      <li key={i} className="flex flex-wrap gap-x-2">
                        <span className="text-xs tabular-nums text-ink-500">{formatDubai(e.created_at)}</span>
                        <span className="text-ink-800">{e.actor_type === "system" ? "Dashboard" : who(e.actor_id)}: {e.from_status ? `${STATUS[e.from_status]?.label ?? e.from_status} → ` : ""}<b>{STATUS[e.to_status]?.label ?? e.to_status}</b></span>
                        {e.note && <span className="w-full text-xs text-ink-600" dir="auto">“{e.note}”</span>}
                      </li>
                    ))}
                  </ol>
                </CardBody>
              </Card>
            </>
          )}

          {!selected && !newCtx && sp.new !== "pick" && (
            <Card><CardBody className="py-10 text-center text-sm text-ink-500">Select a change on the left{canEdit ? ", or start a new one" : ""}.</CardBody></Card>
          )}
        </div>
      </div>
    </>
  );
}

type Db = Awaited<ReturnType<typeof requireUser>>["supabase"];
interface PageLite { id: string; path: string; title: string | null; meta_description: string | null; h1: string | null; page_type: string; alternate_page_id: string | null; locale: string }

/** The parts of the form that still have a [placeholder] or "...": saving is blocked until they are filled in or unticked. */
function Unfilled({ v }: { v: ChangeFormValues }) {
  const parts = unfilledParts(v);
  if (!parts.length) return null;
  return (
    <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-warning">
      Fill in every [placeholder] or &ldquo;…&rdquo; before saving (or untick that part): {parts.join(", ")}.
    </p>
  );
}

/**
 * Data for the "new change" form: the English page, its Arabic page, and the starting values (AI draft or current).
 * With `onlyLang` (a technical-audit fix for one language), the AI draft's title and description are used for that
 * language only and the other keeps what it shows now; the H1 and page copy are not touched.
 */
async function loadNewContext(db: Db, pageId: string, draftId: string | null, onlyLang: "en" | "ar" | null, pub: PublishProfile) {
  const cols = "id, path, title, meta_description, h1, page_type, alternate_page_id, locale";
  const { data: p } = await db.from("seo_pages").select(cols).eq("id", pageId).maybeSingle<PageLite>();
  if (!p) return { error: "Page not found." };
  if (!pub.bilingual) {
    // one English page, title and description (no AI drafts on this website yet)
    if (p.locale !== "en") return { error: `${p.path} is not an English page.` };
    return { en: p, ar: p, values: formFromPages(p, p, false), reason: "", fromDraft: null };
  }
  if (!p.alternate_page_id) return { error: `${p.path} has no linked ${p.locale === "en" ? "Arabic" : "English"} version, so it cannot be changed yet (English and Arabic change together).` };
  const { data: q } = await db.from("seo_pages").select(cols).eq("id", p.alternate_page_id).maybeSingle<PageLite>();
  if (!q) return { error: "The other-language page was not found." };
  const en = p.locale === "en" ? p : q, ar = p.locale === "en" ? q : p;
  const bodyAllowed = bodyAllowedFor(en.page_type) && bodyAllowedFor(ar.page_type);
  let values = formFromPages(en, ar, bodyAllowed);
  let reason = "", fromDraft: string | null = null;
  if (draftId) {
    const { data: d } = await db.from("content_drafts").select("id, page_id, rationale, en, ar").eq("id", draftId).maybeSingle();
    if (d && (d.page_id === en.id || d.page_id === ar.id)) {
      const draftValues = formFromDraft(d.en as DraftLang, d.ar as DraftLang, bodyAllowed);
      values = onlyLang
        ? { ...values, [onlyLang]: { ...values[onlyLang], title: draftValues[onlyLang].title, description: draftValues[onlyLang].description } }
        : draftValues;
      reason = d.rationale;
      fromDraft = d.id;
    }
  }
  return { en, ar, values, reason, fromDraft };
}

/** Values for editing a draft page change. */
async function loadEditValues(db: Db, changes: MetaChange[], pub: PublishProfile): Promise<ChangeFormValues | null> {
  const en = changes.find((c) => c.locale === "en"), ar = changes.find((c) => c.locale === "ar");
  if (!pub.bilingual) return en ? formFromChange(en.proposed, en.proposed, false, { en: "", ar: "" }) : null;
  if (!en || !ar) return null;
  const { data: pages } = await db.from("seo_pages").select("id, page_type, h1").in("id", [en.page_id, ar.page_id]);
  const row = (id: string) => (pages ?? []).find((x) => x.id === id);
  const bodyAllowed = bodyAllowedFor(row(en.page_id)?.page_type) && bodyAllowedFor(row(ar.page_id)?.page_type);
  return formFromChange(en.proposed, ar.proposed, bodyAllowed, { en: row(en.page_id)?.h1 ?? "", ar: row(ar.page_id)?.h1 ?? "" });
}

function ConsolidateTable({ changes, skipped }: { changes: ConsolidateChange[]; skipped: { from_path: string; problem: string }[] }) {
  const skip = new Map(skipped.map((s) => [s.from_path, s.problem]));
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-sm">
        <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
          <tr><th className="px-3 py-2 text-start font-medium">Change</th><th className="px-3 py-2 text-start font-medium">Old URL</th><th className="px-3 py-2 text-start font-medium">Now goes to</th></tr>
        </thead>
        <tbody className="divide-y divide-ink-100 align-top">
          {changes.map((c) => (
            <tr key={`${c.type}-${c.page_id}`}>
              <td className="px-3 py-2 text-xs text-ink-600">
                <Badge className="me-1">{c.locale.toUpperCase()}</Badge>
                {c.type === "redirect" ? "One-hop 301" : `Update links on ${c.linked_from.length} page(s)`}
              </td>
              <td className="px-3 py-2 text-ink-500" dir="auto">
                <bdi>{c.from_path}</bdi>
                {c.type === "redirect" && c.impressions > 0 && <span className="ms-1 text-xs text-ink-400">({c.impressions} impressions, 28 days)</span>}
                {c.type === "link" && <p className="text-xs text-ink-400" dir="auto">linked from {c.linked_from.join(", ")}</p>}
                {skip.has(c.from_path) && c.type === "link" && <p className="text-xs text-warning">{skip.get(c.from_path)}</p>}
              </td>
              <td className="px-3 py-2 text-ink-950" dir="auto"><bdi>{c.to_path}</bdi></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

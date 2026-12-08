import type { Metadata } from "next";
import { Pager, PAGE_SIZE, pageRange, parsePage } from "@/components/pager";
import Link from "next/link";
import { proposeLinkChange } from "@/app/actions/approvals";
import { setSuggestionStatus } from "@/app/actions/seo";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { NoDataYet } from "@/components/no-data";
import { FixedPagesNote, RefreshControl } from "@/components/refresh-control";
import { pageFixes } from "@/lib/seo/fixes";
import { Badge, Card, CardBody, CardHeader, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";

export const metadata: Metadata = { title: "Internal linking" };

interface Overview { pages: number; links: number; suggestions_new: number; suggestions_planned: number;
  weak: { page_id: string; path: string; locale: string; page_type: string; inbound: number; impressions_90d: number }[] }

const VIEWS = [{ key: "new", label: "Suggestions" }, { key: "planned", label: "Planned" }, { key: "done", label: "Done" }, { key: "dismissed", label: "Dismissed" }] as const;

function StatusButton({ id, status, label, variant = "secondary" }: { id: string; status: string; label: string; variant?: "secondary" | "ghost" }) {
  return (
    <ActionForm action={setSuggestionStatus} hideSuccess>
      <input type="hidden" name="id" value={id} /><input type="hidden" name="status" value={status} />
      <SubmitButton variant={variant} className="h-7 px-2.5 text-xs">{label}</SubmitButton>
    </ActionForm>
  );
}

export default async function InternalLinksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const view = VIEWS.find((v) => v.key === sp.view)?.key ?? "new";
  const page = parsePage(sp);
  const { from, to } = pageRange(page);
  // the overview and this page of suggestions load together
  const [{ data }, { data: sugg, count: total }, fixes] = await Promise.all([
    supabase.rpc("internal_link_overview"),
    supabase.from("internal_link_suggestions")
      .select("id, anchor_text, context, reason, score, status, source:seo_pages!internal_link_suggestions_source_page_id_fkey(path, url), target:seo_pages!internal_link_suggestions_target_page_id_fkey(path, url)", { count: "exact" })
      .eq("status", view).order("score", { ascending: false }).range(from, to),
    pageFixes(supabase, ["internal_link"]),
  ]);
  const o = data as Overview | null;
  const header = <PageHeader title="Internal linking" description="How your pages link to each other: pages with few or no links pointing to them, and links worth adding where the text already mentions another page's topic."
    action={canEdit ? <RefreshControl module="links" /> : undefined} />;
  if (!o?.pages) return <>{header}<NoDataYet source="audit" task="technical_audit" /></>;
  // pages that links are already being added to stay out of "need links" until Refresh re-checks the linking pages
  const fixed = o.weak.filter((w) => fixes.linkTargets.has(w.page_id))
    .map((w) => ({ key: w.page_id, path: w.path, label: `links ${fixes.linkTargets.get(w.page_id)!.label}` }));
  o.weak = o.weak.filter((w) => !fixes.linkTargets.has(w.page_id));
  const orphans = o.weak.filter((w) => w.inbound === 0);

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Internal links" value={fmtInt(o.links)} hint={`between ${fmtInt(o.pages)} audited pages`} />
        <Stat label="Orphan pages" value={fmtInt(orphans.length)} hint="no other page links to them" />
        <Stat label="Weakly linked" value={fmtInt(o.weak.length - orphans.length)} hint="1–2 pages link to them" />
        <Stat label="Suggestions" value={fmtInt(o.suggestions_new)} hint={`${fmtInt(o.suggestions_planned)} planned`} />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-3">
        <div className="xl:col-span-2">
          <FilterRow><FilterGroup basePath="/internal-links" param="view" options={VIEWS} current={view} params={{ view }} label="Suggestions" /></FilterRow>
          {canEdit && (view === "new" || view === "planned") && !!sugg?.length && (
            <Card className="mb-3">
              <CardBody>
                <ActionForm action={proposeLinkChange} id="propose-links-form" className="flex flex-wrap items-end gap-3">
                  <div className="min-w-0 flex-1 text-sm text-ink-700">
                    <p className="font-medium text-ink-900">Add links to the website</p>
                    <p className="text-xs text-ink-500">Tick up to 10 suggestions below, then propose them. They go to the Approval center; after an admin approves, a pull request adds the links on the website. The wording never changes.</p>
                  </div>
                  <SubmitButton pendingText="Creating…">Propose ticked links</SubmitButton>
                </ActionForm>
              </CardBody>
            </Card>
          )}
          {!sugg?.length ? <Card><CardBody><EmptyState title="Nothing here">{view === "new" ? "Suggestions are refreshed after each technical audit run." : undefined}</EmptyState></CardBody></Card> : (
            <div className="space-y-3">
              {sugg.map((s) => {
                const src = s.source as unknown as { path: string; url: string } | null;
                const tgt = s.target as unknown as { path: string; url: string } | null;
                return (
                  <Card key={s.id}>
                    <CardBody>
                      <p className="text-sm text-ink-900">
                        {canEdit && (view === "new" || view === "planned") && (
                          <input type="checkbox" name="ids" value={s.id} form="propose-links-form" aria-label={`Select: link ${s.anchor_text} on ${src?.path}`}
                            className="me-2 size-4 translate-y-0.5 accent-red-700" />
                        )}
                        On <a href={src?.url} target="_blank" rel="noreferrer" className="font-medium hover:text-red-700"><bdi>{src?.path}</bdi></a>, link
                        {" "}<Badge tone="brand"><bdi>{s.anchor_text}</bdi></Badge> to{" "}
                        <a href={tgt?.url} target="_blank" rel="noreferrer" className="font-medium hover:text-red-700"><bdi>{tgt?.path}</bdi></a>
                      </p>
                      {s.context && <p className="mt-1 rounded-md bg-ink-50 px-2 py-1 text-xs text-ink-600" dir="auto">{s.context}</p>}
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className="text-xs text-ink-500">Why: {s.reason}</span>
                        {canEdit && (
                          <span className="ms-auto flex gap-2">
                            {s.status !== "planned" && <StatusButton id={s.id} status="planned" label="Plan it" />}
                            {s.status !== "done" && <StatusButton id={s.id} status="done" label="Mark done" />}
                            {s.status !== "dismissed" && <StatusButton id={s.id} status="dismissed" label="Dismiss" variant="ghost" />}
                            {s.status !== "new" && <StatusButton id={s.id} status="new" label="Reopen" variant="ghost" />}
                          </span>
                        )}
                      </div>
                    </CardBody>
                  </Card>
                );
              })}
              {(total ?? 0) > PAGE_SIZE && <Card><Pager basePath="/internal-links" params={{ view }} page={page} total={total ?? 0} label="suggestions" className="border-t-0" /></Card>}
            </div>
          )}
        </div>
        <div>
        <FixedPagesNote items={fixed} />
        <Card>
          <CardHeader title="Pages that need links" description="Fewest internal links first; impressions show which matter most" />
          <CardBody>
            {!o.weak.length ? <EmptyState title="Every page has 3+ internal links" /> : (
              <ul className="divide-y divide-ink-100 text-sm">
                {o.weak.slice(0, 40).map((w) => (
                  <li key={w.page_id} className="flex items-center justify-between gap-3 py-2">
                    <Link href={`/content/${w.page_id}`} className="min-w-0 truncate text-ink-900 hover:text-red-700"><bdi>{w.path}</bdi></Link>
                    <span className="shrink-0 text-xs tabular-nums text-ink-500">{w.inbound === 0 ? <Badge tone="error">orphan</Badge> : `${w.inbound} link(s)`} · {fmtInt(w.impressions_90d)} impr.</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
        </div>
      </div>
    </>
  );
}

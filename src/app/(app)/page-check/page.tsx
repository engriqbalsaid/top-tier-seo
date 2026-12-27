import type { Metadata } from "next";
import Link from "next/link";
import { CircleCheck, CircleX } from "lucide-react";
import { recheckPage } from "@/app/actions/page-check";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Input, Label, PageHeader, Stat } from "@/components/ui";
import { analyzePage, ISSUE_INFO } from "@/lib/audit/analyze";
import { fetchOwnPage } from "@/lib/audit/fetch-page";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { CONTENT_CHECKS } from "@/lib/content-checks";
import { fmtInt, fmtPos } from "@/lib/format";
import { periodRange } from "@/lib/periods";
import { pageContentScore } from "@/lib/seo/content-score";
import { checkPage, missingTerms, pageUrl, type SearchRow, type StoredFacts } from "@/lib/seo/page-check";
import { classifyPath, toPageRef } from "@/lib/seo/urls";
import { currentSite, currentSiteProfile } from "@/lib/site";

export const metadata: Metadata = { title: "Page check" };

// how each check reads when it passes
const PASSED: Record<string, string> = {
  title_length: "Title length", meta_length: "Description length", focus_not_in_title: "Focus search in the title", focus_not_in_h1: "Focus search in the H1",
  focus_not_in_meta: "Focus search in the description", thin_content: "Enough content", duplicate_content: "Unique page", cannibalized: "No competing page",
  no_faq_schema: "FAQ structured data", few_internal_links: "Internal links", no_language_pair: "Language pair", striking_queries_missing: "Searches near page 1 covered",
  low_ctr: "Click-through rate",
};
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const tone = (s: number) => (s >= 80 ? "success" : s >= 60 ? "warning" : "error") as "success" | "warning" | "error";
const Yes = ({ ok }: { ok: boolean }) => ok ? <CircleCheck className="inline size-4 text-success" aria-label="yes" /> : <CircleX className="inline size-4 text-error" aria-label="no" />;

export default async function PageCheck({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const asked = one(sp.url), focusAsked = one(sp.focus).slice(0, 120);
  const [site, settings] = await Promise.all([currentSite(), currentSiteProfile()]);
  const siteUrl = settings?.site_url ?? site?.website ?? "";
  const bilingual = !settings?.locales || settings.locales.length > 1;

  const form = (
    <Card>
      <CardBody>
        <form method="get" className="grid gap-3 md:grid-cols-[1fr_16rem_auto] md:items-end">
          <div>
            <Label htmlFor="url">Page link</Label>
            <Input id="url" name="url" type="text" required defaultValue={asked} placeholder={`${siteUrl.replace(/\/$/, "")}/services/…`} dir="ltr" />
          </div>
          <div>
            <Label htmlFor="focus">Search to rank for (optional)</Label>
            <Input id="focus" name="focus" type="text" defaultValue={focusAsked} placeholder="e.g. villa painting dubai" dir="auto" />
          </div>
          <Button type="submit">Check page</Button>
        </form>
        <p className="mt-2 text-xs text-ink-500">
          The page is fetched from the website now, so a change shows here as soon as it is live. Without a search, the page&apos;s tracked keyword or top Google search is used.
        </p>
      </CardBody>
    </Card>
  );
  const header = (
    <PageHeader title="Page check"
      description={`Paste a link to a page of ${site?.name ?? "the website"}: it is scored now, with the same checks as Content optimisation, and you get what to change.`} />
  );
  if (!asked) return <>{header}{form}</>;

  const target = pageUrl(asked, siteUrl);
  const fail = (title: string, text: string) => <>{header}{form}<Card className="mt-6"><CardBody><EmptyState title={title}>{text}</EmptyState></CardBody></Card></>;
  if ("error" in target) return fail("Cannot check this link", target.error);
  const origin = new URL(siteUrl).origin;

  let fetched: Awaited<ReturnType<typeof fetchOwnPage>>;
  try {
    fetched = await fetchOwnPage(target.url, new URL(siteUrl).hostname, { fetchImpl: fetch, signal: AbortSignal.timeout(25_000) });
  } catch (e) {
    return fail("The page could not be fetched", `${(e as Error).message}. Check the link opens in a browser and try again.`);
  }
  const { info, html } = fetched;
  if (info.offsiteRedirect) return fail("The page redirects to another website", `It goes to ${info.offsiteRedirect}.`);
  if (!html) return fail(`The page answered with HTTP ${info.status}`, info.status >= 400 ? "It does not load for visitors: restore it or redirect it." : "It is not an HTML page.");

  const ref = toPageRef(info.finalUrl, origin);
  const path = ref?.path ?? new URL(info.finalUrl).pathname;
  const { data: page } = ref ? await supabase.from("seo_pages")
    .select("id, path, locale, page_type, alternate_page_id, last_audited_at, in_sitemap").eq("url", ref.url).maybeSingle() : { data: null };
  const pageType = page?.page_type ?? classifyPath(path);
  const locale = (page?.locale ?? ref?.locale ?? "en") as "en" | "ar";
  const a = analyzePage(html, { url: info.finalUrl, locale, page_type: pageType }, info, origin, { bilingual });

  // what the dashboard already knows: Google searches, links from other pages, duplicates, competing pages
  const { data: range } = await supabase.rpc("google_data_range");
  const last = (range as { gsc_last: string | null } | null)?.gsc_last;
  const period = last ? periodRange("3m", last) : null;
  const [queries, kw, inbound, dup, stored] = page ? await Promise.all([
    period ? supabase.rpc("content_page_queries", { p_page_id: page.id, p_from: period.from, p_to: period.to }).then((r) => (r.data ?? []) as SearchRow[]) : Promise.resolve([] as SearchRow[]),
    supabase.from("seo_keywords").select("normalized").eq("target_page_id", page.id).order("tracked", { ascending: false })
      .order("search_volume", { ascending: false, nullsFirst: false }).limit(1).then((r) => (r.data?.[0]?.normalized as string | undefined) ?? null),
    supabase.from("page_links").select("source_page_id").eq("target_page_id", page.id).then((r) => new Set((r.data ?? []).map((l) => l.source_page_id)).size),
    supabase.from("audit_issues").select("issue_code, details").eq("page_id", page.id).is("resolved_at", null).in("issue_code", ["near_duplicate", "google_canonical_other"])
      .then((r) => (r.data ?? []) as { issue_code: string; details: { unique_words?: number } | null }[]),
    period ? pageContentScore(supabase, page.id, period.from, period.to) : Promise.resolve(null),
  ]) : [[], null, null, [], null] as const;
  const rows = (queries as SearchRow[]).map((q) => ({ ...q, clicks: Number(q.clicks), impressions: Number(q.impressions), avg_position: q.avg_position == null ? null : Number(q.avg_position) }));
  const uniques = dup.map((d) => d.details?.unique_words).filter((n): n is number => typeof n === "number");
  const facts: StoredFacts = {
    known: !!page, keyword: kw, queries: rows, inbound, duplicate: dup.length > 0, uniqueWords: uniques.length ? Math.min(...uniques) : null,
    cannibalized: !!stored?.failed.includes("cannibalized"), hasPair: page ? !!page.alternate_page_id : null,
  };
  const other = locale === "en" ? "ar" : "en";
  const hasOther = Object.keys(a.audit.hreflang).some((k) => k.toLowerCase().startsWith(other));
  const r = checkPage(pageType, {
    title: a.audit.title, meta: a.audit.meta_description, h1: a.audit.h1, text: a.content.text, wordCount: a.audit.word_count,
    schemaTypes: a.audit.schema_types, hasOtherLanguage: bilingual ? hasOther : null,
  }, facts, { focus: focusAsked || null, bilingual });
  const failed = r.checks.filter((c) => !c.ok), passed = r.checks.filter((c) => c.ok);
  const technical = a.issues.filter((i) => !["title_missing", "title_too_long", "title_too_short", "meta_missing", "meta_too_long", "meta_too_short", "thin_content"].includes(i.code));

  return (
    <>
      {header}
      {form}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink-600">
          <a href={info.finalUrl} target="_blank" rel="noreferrer" className="font-medium text-red-700 hover:underline" dir="ltr">{decodeURI(path)}</a>
          {" · "}{locale === "ar" ? "Arabic" : "English"} {pageType.replace("_", " ")} page · fetched just now (HTTP {info.status}, {fmtInt(info.responseMs)} ms)
          {info.redirectChain.length > 0 && <> · redirected from {decodeURI(new URL(info.redirectChain[0]).pathname)}</>}
        </p>
        {page && (
          <div className="flex flex-wrap items-start gap-2">
            <Link href={`/content/${page.id}`} className="inline-flex h-9 items-center rounded-lg border border-ink-200 bg-white px-4 text-sm font-medium text-ink-700 hover:bg-ink-50">
              AI improvement draft
            </Link>
            {canEdit && (
              <ActionForm action={recheckPage} className="flex max-w-xs flex-col items-end gap-1">
                <input type="hidden" name="page_id" value={page.id} />
                <SubmitButton pendingText="Starting…">Update the dashboard now</SubmitButton>
              </ActionForm>
            )}
          </div>
        )}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Score now (live page)" value={<Badge tone={tone(r.score)} className="text-base">{r.score} / 100</Badge>} hint={`${failed.length} check(s) to improve`} />
        <Stat label="Score in the dashboard" value={stored ? `${stored.score} / 100` : "–"}
          hint={page?.last_audited_at ? `last audit ${page.last_audited_at.slice(0, 10)}` : page ? "not audited yet" : "page not in the dashboard"} />
        <Stat label="Words" value={fmtInt(a.audit.word_count)} hint={`${a.content.headings.length} H2/H3 headings`} />
        <Stat label="Focus search" value={r.focus ? <bdi className="text-base">{r.focus}</bdi> : "–"}
          hint={r.focusFrom === "asked" ? "entered by you" : r.focusFrom === "keyword" ? "tracked keyword" : r.focusFrom === "search" ? "top Google search (3 months)" : "enter a search above"} />
      </div>
      {!page && (
        <p className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-warning">
          This page is not in the dashboard yet (not in the sitemap, or not imported), so Google data, links from other pages and duplicate checks are left out of the score.
        </p>
      )}

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title="What to change" description="Biggest gain first. Points: how much each fix adds to the score." />
          <CardBody>
            {!failed.length ? <EmptyState title="All checks pass" /> : (
              <ul className="space-y-4">
                {failed.map((c) => (
                  <li key={c.code}>
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink-900">
                      {CONTENT_CHECKS[c.code]?.label ?? c.code}<Badge tone="brand">+{c.weight}</Badge>
                      {c.source === "stored" && <Badge>from the last audit</Badge>}
                    </p>
                    <p className="text-xs text-ink-700" dir="auto">{c.detail}</p>
                    <p className="text-xs text-ink-500">{CONTENT_CHECKS[c.code]?.fix}</p>
                  </li>
                ))}
              </ul>
            )}
            {passed.length > 0 && (
              <details className="mt-4"><summary className="cursor-pointer text-xs uppercase tracking-wide text-ink-500">Passed ({passed.length})</summary>
                <ul className="mt-2 space-y-1 text-xs text-ink-600">{passed.map((c) => <li key={c.code}><Yes ok /> {PASSED[c.code] ?? c.code}: <span dir="auto">{c.detail}</span></li>)}</ul>
              </details>
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="The live page" />
          <CardBody className="space-y-3 text-sm" dir="auto">
            <div><p className="text-xs uppercase tracking-wide text-ink-500">Title ({a.audit.title?.length ?? 0})</p><p className="text-ink-900">{a.audit.title ?? "–"}</p></div>
            <div><p className="text-xs uppercase tracking-wide text-ink-500">Meta description ({a.audit.meta_description?.length ?? 0})</p><p className="text-ink-900">{a.audit.meta_description ?? "–"}</p></div>
            <div><p className="text-xs uppercase tracking-wide text-ink-500">H1{a.audit.h1.length > 1 ? ` (${a.audit.h1.length})` : ""}</p><p className="text-ink-900">{a.audit.h1.join(" · ") || "–"}</p></div>
            {a.content.headings.length > 0 && (
              <details><summary className="cursor-pointer text-xs uppercase tracking-wide text-ink-500">Headings ({a.content.headings.length})</summary>
                <ul className="mt-1 space-y-0.5 text-xs text-ink-700">{a.content.headings.map((h, i) => <li key={i} className={h.level === 3 ? "ps-4" : ""}>{h.text}</li>)}</ul></details>
            )}
            <p className="text-xs text-ink-500">Structured data: {a.audit.schema_types.join(", ") || "none"} · images without alt text: {a.audit.images_missing_alt} of {a.audit.images_total} · links on the page to your other pages: {a.audit.internal_links_out}</p>
          </CardBody>
        </Card>
      </div>

      {r.striking.length > 0 && (
        <Card className="mt-6">
          <CardHeader title="Searches near page 1 the page does not cover" description="Google shows this page at positions 4–20 for these, but these words are not on the page. Answer each in a section or FAQ." />
          <CardBody>
            <ul className="space-y-1.5 text-sm">
              {r.striking.slice(0, 15).map((q) => (
                <li key={q.query}><bdi className="font-medium text-ink-900">{q.query}</bdi> <span className="text-xs text-ink-500">pos. {fmtPos(q.avg_position)} · {fmtInt(q.impressions)} impr. · missing: <bdi>{q.missing.join(", ")}</bdi></span></li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}

      {rows.length > 0 && (
        <Card className="mt-6">
          <CardHeader title="Google searches this page appears for" description={`Search Console, ${period?.from} – ${period?.to}. Title, H1 and text are checked on the live page.`} />
          <CardBody className="overflow-x-auto p-0">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>{["Search", "Clicks", "Impr.", "Pos.", "Title", "H1", "Text"].map((h, i) => <th key={h} className={`px-3 py-2.5 font-medium ${i ? "text-end" : "text-start"}`}>{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {rows.slice(0, 25).map((q) => (
                  <tr key={q.query}>
                    <td className="px-3 py-2 text-ink-900"><bdi>{q.query}</bdi></td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtInt(q.clicks)}</td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtInt(q.impressions)}</td>
                    <td className="px-3 py-2 text-end tabular-nums">{fmtPos(q.avg_position)}</td>
                    <td className="px-3 py-2 text-end"><Yes ok={!missingTerms(a.audit.title, q.query).length} /></td>
                    <td className="px-3 py-2 text-end"><Yes ok={!missingTerms(a.audit.h1.join(" "), q.query).length} /></td>
                    <td className="px-3 py-2 text-end"><Yes ok={!missingTerms(a.content.text, q.query).length} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardBody>
        </Card>
      )}

      {technical.length > 0 && (
        <Card className="mt-6">
          <CardHeader title="Technical issues on the page" description="Not part of the content score; fix them in the website code." />
          <CardBody>
            <ul className="space-y-2 text-sm">
              {technical.map((i) => (
                <li key={i.code}><p className="font-medium text-ink-900">{ISSUE_INFO[i.code]?.title ?? i.code} <Badge tone={i.severity === "critical" ? "error" : i.severity === "warning" ? "warning" : "neutral"}>{i.severity}</Badge></p>
                  <p className="text-xs text-ink-500">{ISSUE_INFO[i.code]?.fix}</p></li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}
    </>
  );
}

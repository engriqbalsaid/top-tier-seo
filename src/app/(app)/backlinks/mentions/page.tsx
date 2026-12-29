import type { Metadata } from "next";
import Link from "next/link";
import { mentionToOpportunity, setMentionStatus } from "@/app/actions/mentions";
import { ActionForm, SubmitButton } from "@/components/action-form";
import { FilterGroup, FilterRow } from "@/components/filters";
import { Pager, pageRange, parsePage } from "@/components/pager";
import { Badge, Card, CardBody, EmptyState, PageHeader, Stat } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { integrationStatus } from "@/lib/env";
import { fmtInt } from "@/lib/format";
import { formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "Brand mentions" };

const BASE = "/backlinks/mentions";
const SIZE = 25;
const SHOW = [
  { key: "unlinked", label: "Not linking to you" }, { key: "all", label: "All" }, { key: "linked", label: "Linking to you" },
  { key: "opportunity", label: "Link opportunities" }, { key: "ignored", label: "Ignored" },
] as const;
type Show = (typeof SHOW)[number]["key"];

type Mention = {
  id: string; url: string; domain: string; title: string | null; snippet: string | null; language: string | null;
  domain_rating: number | null; published_at: string | null; matched_at: string; links_to_site: boolean | null; status: string;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const short = (url: string) => { try { const u = new URL(url); return decodeURI(u.hostname.replace(/^www\./, "") + u.pathname).replace(/\/$/, ""); } catch { return url; } };

function LinkBadge({ v }: { v: boolean | null }) {
  if (v === true) return <Badge tone="success">links to you</Badge>;
  if (v === false) return <Badge tone="warning">no link to you</Badge>;
  return <Badge>link not known</Badge>;
}

function Actions({ m }: { m: Mention }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {m.status !== "opportunity" && m.links_to_site !== true && (
        <ActionForm action={mentionToOpportunity}>
          <input type="hidden" name="id" value={m.id} />
          <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs" pendingText="Adding…">Add to link opportunities</SubmitButton>
        </ActionForm>
      )}
      <ActionForm action={setMentionStatus} hideSuccess>
        <input type="hidden" name="id" value={m.id} />
        <input type="hidden" name="status" value={m.status === "ignored" ? "new" : "ignored"} />
        <SubmitButton variant="secondary" className="h-8 px-2.5 text-xs">{m.status === "ignored" ? "Restore" : "Ignore"}</SubmitButton>
      </ActionForm>
    </div>
  );
}

export default async function BrandMentionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const sp = await searchParams;
  const show = (SHOW.find((s) => s.key === one(sp.show))?.key ?? "unlinked") as Show;
  const page = parsePage(sp);
  const { from, to } = pageRange(page, SIZE);
  const configured = integrationStatus().find((i) => i.key === "firehose")?.configured ?? false;

  let list = supabase.from("brand_mentions")
    .select("id, url, domain, title, snippet, language, domain_rating, published_at, matched_at, links_to_site, status", { count: "exact" })
    .order("matched_at", { ascending: false }).range(from, to);
  if (show === "unlinked") list = list.eq("status", "new").or("links_to_site.is.null,links_to_site.eq.false");
  else if (show === "linked") list = list.eq("links_to_site", true);
  else if (show === "opportunity" || show === "ignored") list = list.eq("status", show);
  else list = list.neq("status", "ignored");

  const head = () => supabase.from("brand_mentions").select("id", { count: "exact", head: true });
  const [{ data, count, error }, total, unlinked, linked, last] = await Promise.all([
    list,
    head().neq("status", "ignored"),
    head().eq("status", "new").or("links_to_site.is.null,links_to_site.eq.false"),
    head().eq("links_to_site", true),
    supabase.from("brand_mentions").select("matched_at").order("matched_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const rows = (data ?? []) as Mention[];

  return (
    <>
      <PageHeader title="Brand mentions"
        description="Pages on other websites that newly mention this website, found by Ahrefs’ crawler (Firehose), checked once a day. A mention without a link is the easiest link to ask for: the author already knows you. Add it to your link opportunities to follow it up; nothing is sent automatically."
        action={<Link href="/backlinks" className="text-sm font-medium text-red-700 hover:underline">← Backlinks</Link>} />

      {!configured && (
        <Card className="mb-6"><CardBody>
          <EmptyState title="Firehose is not connected">
            Add FIREHOSE_API_KEY (a tap token fh_… or a management key fhm_… from firehose.com) to the portal’s environment variables on Hostinger, then run the brand_mentions job in Settings.
          </EmptyState>
        </CardBody></Card>
      )}

      <div className="mb-6 grid gap-4 sm:grid-cols-4">
        <Stat label="Mentions (actual)" value={fmtInt(total.count ?? 0)} />
        <Stat label="Not linking to you" value={fmtInt(unlinked.count ?? 0)} />
        <Stat label="Already linking to you" value={fmtInt(linked.count ?? 0)} />
        <Stat label="Latest mention" value={last.data?.matched_at ? formatDubai(last.data.matched_at) : "–"} />
      </div>

      <FilterRow note="Domain Rating (DR) is Ahrefs’ figure for the whole website, sent with each match.">
        <FilterGroup basePath={BASE} param="show" options={SHOW} current={show} params={{}} label="Show" />
      </FilterRow>

      {error ? (
        <Card><CardBody><EmptyState title="Brand mentions could not be loaded">Run SQL 21 in Supabase if it has not been applied yet.</EmptyState></CardBody></Card>
      ) : !rows.length ? (
        <Card><CardBody>
          <EmptyState title={show === "unlinked" ? "No unlinked mentions" : "No mentions here yet"}>
            {configured ? "The daily check adds pages as Ahrefs’ crawler finds new mentions of this website’s name or address." : "Mentions appear once Firehose is connected."}
          </EmptyState>
        </CardBody></Card>
      ) : (
        <Card>
          <CardBody className="divide-y divide-ink-100 p-0">
            {rows.map((m) => (
              <div key={m.id} className="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <a href={m.url} target="_blank" rel="noreferrer nofollow" className="font-medium text-ink-900 hover:text-red-700">
                    <bdi>{m.title || short(m.url)}</bdi>
                  </a>
                  <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-ink-500">
                    <span className="font-medium text-ink-700">{m.domain}</span>
                    {m.domain_rating !== null && <span>DR {m.domain_rating} <Badge className="ms-1">Ahrefs</Badge></span>}
                    <LinkBadge v={m.links_to_site} />
                    {m.status === "opportunity" && <Badge tone="success">in link opportunities</Badge>}
                    {m.status === "ignored" && <Badge>ignored</Badge>}
                    <span>found {formatDubai(m.matched_at)}{m.published_at ? ` · published ${formatDubai(m.published_at)}` : ""}</span>
                  </p>
                  {m.snippet && <p className="mt-1.5 text-sm text-ink-700"><bdi>{m.snippet}</bdi></p>}
                </div>
                {canEdit && <Actions m={m} />}
              </div>
            ))}
          </CardBody>
        </Card>
      )}
      <Pager basePath={BASE} params={{ show }} page={page} total={count ?? 0} size={SIZE} label="mentions" className="mt-4" />
    </>
  );
}

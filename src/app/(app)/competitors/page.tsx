import type { Metadata } from "next";
import { currentSite } from "@/lib/site";
import Link from "next/link";
import { addCompetitor, ignoreCompetitorDomain, setCompetitorActive, unignoreCompetitorDomain } from "@/app/actions/seo";
import { ActionForm, FieldError, SubmitButton } from "@/components/action-form";
import { Badge, Card, CardBody, CardHeader, EmptyState, Input, Label, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";

export const metadata: Metadata = { title: "Competitors" };

interface Row {
  id: string; domain: string; name: string | null; active: boolean; domain_authority: number | null; da_change: number | null;
  linking_root_domains: number | null; keywords_both: number; keywords_they_win: number; keywords_we_win: number; linking_domains_known: number;
}

interface Candidate {
  domain: string; keywords_above: number; best_position: number; avg_position: number | null; keywords: string[];
  example_url: string | null; is_directory: boolean; competitor_id: string | null; competitor_active: boolean | null;
  competitor_source: string | null; ignored: boolean; checked_on: string | null;
}

/** A small form that posts one domain to an action (add, ignore, stop ignoring). */
function DomainButton({ action, domain, label, pending, variant = "ghost" }: {
  action: typeof addCompetitor; domain: string; label: string; pending: string; variant?: "ghost" | "secondary";
}) {
  return (
    <ActionForm action={action} hideSuccess className="inline-block">
      <input type="hidden" name="domain" value={domain} />
      <SubmitButton variant={variant} pendingText={pending} className="h-7 px-2 text-xs">{label}</SubmitButton>
    </ActionForm>
  );
}

export default async function CompetitorsPage() {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const ownDomain = (await currentSite())?.domain ?? "";
  const [{ data }, { data: own }, { data: cand }, { data: meta }, { data: ign }] = await Promise.all([
    supabase.rpc("competitor_overview"),
    supabase.rpc("backlink_overview", { p_domain: ownDomain }),
    supabase.rpc("competitor_candidates", { p_days: 28 }),
    supabase.from("competitors").select("id, source, found_at"),
    supabase.from("competitor_ignored_domains").select("domain, created_at").order("domain"),
  ]);
  const rows = (data ?? []) as Row[];
  const candidates = (cand ?? []) as Candidate[];
  const byDomain = new Map(candidates.map((c) => [c.domain, c]));
  const source = new Map(((meta ?? []) as { id: string; source: string; found_at: string | null }[]).map((m) => [m.id, m]));
  const ignored = (ign ?? []) as { domain: string; created_at: string }[];
  const ignoredSet = new Set(ignored.map((i) => i.domain));
  const others = candidates.filter((c) => !c.competitor_id && !c.is_directory && !c.ignored).slice(0, 25);
  const directories = candidates.filter((c) => c.is_directory && !c.competitor_id).slice(0, 15);
  const lastCheck = candidates.reduce<string | null>((m, c) => (c.checked_on && (!m || c.checked_on > m) ? c.checked_on : m), null);
  const ownDa = (own as { latest?: { domain_authority: number | null } } | null)?.latest?.domain_authority ?? null;

  return (
    <>
      <PageHeader title="Competitors"
        action={
          <span className="flex flex-col items-end gap-1 text-sm font-medium">
            <Link href="/competitors/outranked" className="text-red-700 hover:underline">Keywords where they outrank you →</Link>
            <Link href="/backlinks/competitor-links" className="text-red-700 hover:underline">Where they have backlinks (and where to post) →</Link>
          </span>
        }
        description="Domain Authority and linking domains from Moz (weekly), and who wins on your tracked keywords in Google Dubai (daily). Sites that rank above your page on 3 or more tracked keywords are added automatically after the daily rank check (up to 10; directories, social sites and ignored domains never are)." />
      <div className="grid gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title={`Competitors (${rows.length})`} description={ownDa != null ? `Your Domain Authority: ${Math.round(Number(ownDa))}` : "Your Domain Authority appears after the first Moz run"} />
          <CardBody className="overflow-x-auto p-0">
            {!rows.length ? <div className="p-5"><EmptyState title="No competitors yet">Add the businesses you lose customers to in Google.</EmptyState></div> : (
              <table className="w-full min-w-[680px] text-sm">
                <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                  <tr>
                    <th className="px-3 py-2.5 text-start font-medium">Competitor</th>
                    <th className="px-3 py-2.5 text-end font-medium">DA</th>
                    <th className="px-3 py-2.5 text-end font-medium">Linking domains</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Tracked keywords where they rank above you (or you do not rank)">They win</th>
                    <th className="px-3 py-2.5 text-end font-medium" title="Tracked keywords where you rank above them">You win</th>
                    <th className="px-3 py-2.5 text-end font-medium"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-100">
                  {rows.map((c) => (
                    <tr key={c.id} className={c.active ? "" : "opacity-60"}>
                      <td className="px-3 py-2">
                        <p className="font-medium text-ink-900">{c.name ?? c.domain}</p>
                        <p className="text-xs text-ink-500">
                          {c.domain}{" "}
                          {source.get(c.id)?.source === "auto" && <Badge tone="brand" title={source.get(c.id)?.found_at ? `Found ${source.get(c.id)!.found_at!.slice(0, 10)}` : undefined}>found automatically</Badge>}{" "}
                          {!c.active && <Badge>{ignoredSet.has(c.domain) ? "ignored" : "paused"}</Badge>}
                        </p>
                        {byDomain.get(c.domain) && (
                          <p className="mt-0.5 text-xs text-ink-600">Above you on: {byDomain.get(c.domain)!.keywords.join(", ")}
                            {byDomain.get(c.domain)!.keywords_above > byDomain.get(c.domain)!.keywords.length ? ` and ${byDomain.get(c.domain)!.keywords_above - byDomain.get(c.domain)!.keywords.length} more` : ""}</p>
                        )}
                      </td>
                      <td className="px-3 py-2 text-end tabular-nums">
                        {c.domain_authority == null ? "–" : Math.round(Number(c.domain_authority))}
                        {c.da_change ? <span className="ms-1 text-[11px] text-ink-500">({Number(c.da_change) > 0 ? "+" : ""}{Number(c.da_change).toFixed(0)})</span> : null}
                      </td>
                      <td className="px-3 py-2 text-end tabular-nums">{c.linking_root_domains == null ? "–" : fmtInt(c.linking_root_domains)}</td>
                      <td className="px-3 py-2 text-end tabular-nums">{c.keywords_they_win}</td>
                      <td className="px-3 py-2 text-end tabular-nums">{c.keywords_we_win}</td>
                      <td className="px-3 py-2 text-end">
                        {canEdit && (
                          <div className="flex justify-end gap-1">
                            <ActionForm action={setCompetitorActive} hideSuccess>
                              <input type="hidden" name="id" value={c.id} />
                              <input type="hidden" name="active" value={c.active ? "false" : "true"} />
                              <SubmitButton variant="ghost" className="h-7 px-2 text-xs">{c.active ? "Pause" : "Resume"}</SubmitButton>
                            </ActionForm>
                            {source.get(c.id)?.source === "auto" && !ignoredSet.has(c.domain) && (
                              <DomainButton action={ignoreCompetitorDomain} domain={c.domain} label="Not a competitor" pending="Ignoring…" />
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>

        <div className="space-y-6">
          {canEdit && (
            <Card>
              <CardHeader title="Add competitor" description="Paused competitors are kept but not measured (saves Moz quota)." />
              <CardBody>
                <ActionForm action={addCompetitor} className="space-y-3">
                      <div>
                        <Label htmlFor="domain">Domain</Label>
                        <Input id="domain" name="domain" required placeholder="competitor.ae" />
                        <FieldError name="domain" />
                      </div>
                      <div>
                        <Label htmlFor="name">Name (optional)</Label>
                        <Input id="name" name="name" />
                      </div>
                      <SubmitButton pendingText="Adding…">Add competitor</SubmitButton>
                </ActionForm>
              </CardBody>
            </Card>
          )}
          <Card>
            <CardHeader title="Link gap" />
            <CardBody className="text-sm text-ink-600">
              Sites that link to your competitors but not to you are listed on the{" "}
              <Link href="/backlinks#link-gap" className="font-medium text-red-700 hover:underline">Backlinks</Link> page.
            </CardBody>
          </Card>
        </div>
      </div>

      <Card className="mt-6">
        <CardHeader title={`Other sites above you in Google (${others.length})`}
          description={`Domains ranking above your page on tracked keywords where you rank, from the latest daily check of each keyword in the last 28 days${lastCheck ? ` (latest ${lastCheck})` : ""}. Actual Google Dubai results (desktop).`} />
        <CardBody className="overflow-x-auto p-0">
          {!others.length ? (
            <div className="p-5"><EmptyState title={candidates.length ? "No other sites above you" : "No Google results stored yet"}>
              {candidates.length ? "Every site above you on several keywords is already listed, ignored, or a directory." : "They appear after the next daily rank check (rank_tracking, needs SERPER_API_KEY)."}
            </EmptyState></div>
          ) : (
            <table className="w-full min-w-[680px] text-sm">
              <thead className="border-b border-ink-100 text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-3 py-2.5 text-start font-medium">Site</th>
                  <th className="px-3 py-2.5 text-end font-medium" title="Tracked keywords where this site ranks above your page">Above you on</th>
                  <th className="px-3 py-2.5 text-end font-medium">Best position</th>
                  <th className="px-3 py-2.5 text-end font-medium"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {others.map((c) => (
                  <tr key={c.domain}>
                    <td className="px-3 py-2">
                      <p className="font-medium text-ink-900">{c.domain}</p>
                      <p className="text-xs text-ink-600">{c.keywords.join(", ")}{c.keywords_above > c.keywords.length ? ` and ${c.keywords_above - c.keywords.length} more` : ""}</p>
                    </td>
                    <td className="px-3 py-2 text-end tabular-nums">{c.keywords_above} {c.keywords_above === 1 ? "keyword" : "keywords"}</td>
                    <td className="px-3 py-2 text-end tabular-nums">#{c.best_position}</td>
                    <td className="px-3 py-2 text-end">
                      {canEdit && (
                        <div className="flex justify-end gap-1">
                          <DomainButton action={addCompetitor} domain={c.domain} label="Add" pending="Adding…" variant="secondary" />
                          <DomainButton action={ignoreCompetitorDomain} domain={c.domain} label="Ignore" pending="Ignoring…" />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardBody>
      </Card>

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title="Directories and social sites above you"
            description="Listings and social pages that outrank you. They are not added as competitors; a listing on the bigger ones can still bring customers." />
          <CardBody>
            {!directories.length ? <EmptyState title="None found" /> : (
              <ul className="divide-y divide-ink-100 text-sm">
                {directories.map((d) => (
                  <li key={d.domain} className="flex items-center justify-between gap-3 py-2">
                    <span><span className="font-medium text-ink-900">{d.domain}</span>
                      <span className="block text-xs text-ink-600">{d.keywords.join(", ")}</span></span>
                    <span className="shrink-0 text-xs tabular-nums text-ink-600">{d.keywords_above} {d.keywords_above === 1 ? "keyword" : "keywords"} · best #{d.best_position}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title={`Ignored domains (${ignored.length})`} description="Never added automatically. Adding one by hand removes it from this list." />
          <CardBody>
            {!ignored.length ? <EmptyState title="Nothing ignored" /> : (
              <ul className="divide-y divide-ink-100 text-sm">
                {ignored.map((i) => (
                  <li key={i.domain} className="flex items-center justify-between gap-3 py-2">
                    <span className="text-ink-800">{i.domain}</span>
                    {canEdit && <DomainButton action={unignoreCompetitorDomain} domain={i.domain} label="Stop ignoring" pending="Saving…" />}
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>
    </>
  );
}

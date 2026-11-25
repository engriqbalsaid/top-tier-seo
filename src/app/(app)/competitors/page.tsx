import type { Metadata } from "next";
import Link from "next/link";
import { addCompetitor, setCompetitorActive } from "@/app/actions/seo";
import { ActionForm, FieldError, SubmitButton } from "@/components/action-form";
import { Badge, Card, CardBody, CardHeader, EmptyState, Input, Label, PageHeader } from "@/components/ui";
import { requireUser, roleAtLeast } from "@/lib/auth";
import { fmtInt } from "@/lib/format";

export const metadata: Metadata = { title: "Competitors" };

interface Row {
  id: string; domain: string; name: string | null; active: boolean; domain_authority: number | null; da_change: number | null;
  linking_root_domains: number | null; keywords_both: number; keywords_they_win: number; keywords_we_win: number; linking_domains_known: number;
}

export default async function CompetitorsPage() {
  const { supabase, profile } = await requireUser();
  const canEdit = roleAtLeast(profile?.role, "editor");
  const [{ data }, { data: own }] = await Promise.all([
    supabase.rpc("competitor_overview"),
    supabase.rpc("backlink_overview", { p_domain: "toptiertechservices.com" }),
  ]);
  const rows = (data ?? []) as Row[];
  const ownDa = (own as { latest?: { domain_authority: number | null } } | null)?.latest?.domain_authority ?? null;

  return (
    <>
      <PageHeader title="Competitors"
        description="Domain Authority and linking domains from Moz (weekly), and who wins on your tracked keywords in Google Dubai (daily)." />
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
                        <p className="text-xs text-ink-500">{c.domain} {!c.active && <Badge>paused</Badge>}</p>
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
                          <ActionForm action={setCompetitorActive} hideSuccess>
                            <input type="hidden" name="id" value={c.id} />
                            <input type="hidden" name="active" value={c.active ? "false" : "true"} />
                            <SubmitButton variant="ghost" className="h-7 px-2 text-xs">{c.active ? "Pause" : "Resume"}</SubmitButton>
                          </ActionForm>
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
    </>
  );
}

import type { Metadata } from "next";
import { Pager, PAGE_SIZE, pageRange, parsePage } from "@/components/pager";
import { Badge, Card, CardBody, EmptyState, PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { formatDubai } from "@/lib/utils";

export const metadata: Metadata = { title: "Activity log" };

const actorTone = { user: "neutral", ai: "brand", system: "warning", cron: "success" } as const;

export default async function ActivityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase } = await requireUser();
  const page = parsePage(await searchParams);
  const { from, to } = pageRange(page);
  const { data: logs, error, count } = await supabase
    .from("activity_logs")
    .select("id, created_at, actor_type, actor_label, module, action, entity_type, details", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(from, to);

  return (
    <>
      <PageHeader title="Activity log" description="Every action by people, the AI and scheduled jobs. This log cannot be edited or deleted." />
      <Card>
        <CardBody className="overflow-x-auto p-0">
          {error ? <p className="p-5 text-sm text-error">The activity log could not be loaded.</p> : !logs?.length ? (
            <div className="p-5"><EmptyState title="No activity yet" /></div>
          ) : (
            <table className="w-full min-w-[640px] text-sm">
              <thead className="border-b border-ink-100 text-start text-xs uppercase tracking-wide text-ink-500">
                <tr>
                  <th className="px-5 py-3 text-start font-medium">When (Dubai)</th>
                  <th className="px-5 py-3 text-start font-medium">Who</th>
                  <th className="px-5 py-3 text-start font-medium">Module</th>
                  <th className="px-5 py-3 text-start font-medium">Action</th>
                  <th className="px-5 py-3 text-start font-medium">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {logs.map((l) => (
                  <tr key={l.id} className="align-top">
                    <td className="whitespace-nowrap px-5 py-3 text-ink-600">{formatDubai(l.created_at)}</td>
                    <td className="px-5 py-3">
                      <Badge tone={actorTone[l.actor_type as keyof typeof actorTone] ?? "neutral"}>{l.actor_type}</Badge>
                      {l.actor_label && <p className="mt-1 text-xs text-ink-500">{l.actor_label}</p>}
                    </td>
                    <td className="px-5 py-3 text-ink-700">{l.module}</td>
                    <td className="px-5 py-3 font-medium text-ink-900">{l.action}</td>
                    <td className="max-w-md px-5 py-3">
                      <code className="block break-all text-xs text-ink-500">{JSON.stringify(l.details)}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Pager basePath="/activity" page={page} total={count ?? 0} size={PAGE_SIZE} label="entries" />
        </CardBody>
      </Card>
    </>
  );
}

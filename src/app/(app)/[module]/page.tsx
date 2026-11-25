import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Card, CardBody, PageHeader } from "@/components/ui";
import { CURRENT_PHASE, findModule } from "@/lib/modules";

// Placeholder for modules delivered in later phases. A module that is built gets its own route folder,
// which takes precedence over this dynamic segment.
type Props = { params: Promise<{ module: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const m = findModule((await params).module);
  return { title: m?.label ?? "Not found" };
}

export default async function ModulePlaceholder({ params }: Props) {
  const m = findModule((await params).module);
  if (!m || m.slug === "" || m.phase <= CURRENT_PHASE) notFound();
  return (
    <>
      <PageHeader title={m.label} description={m.description} />
      <Card>
        <CardBody className="py-10 text-center">
          <p className="text-sm font-medium text-ink-800">Coming in phase {m.phase}</p>
          <p className="mt-1 text-sm text-ink-500">See docs/PLAN.md for what this module will include.</p>
        </CardBody>
      </Card>
    </>
  );
}

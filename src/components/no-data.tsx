import Link from "next/link";
import { Card, CardBody } from "@/components/ui";

/** Shown on a report page before its first successful import. */
export function NoDataYet({ source, task }: { source: string; task: string }) {
  return (
    <Card>
      <CardBody className="py-10 text-center">
        <p className="text-sm font-medium text-ink-800">No {source} data yet</p>
        <p className="mx-auto mt-1 max-w-lg text-sm text-ink-500">
          Data appears after the first run of the <code className="text-xs">{task}</code> job. Check the setup steps in{" "}
          <code className="text-xs">docs/GOOGLE.md</code>, then enable the job in{" "}
          <Link href="/settings" className="font-medium text-red-700 hover:underline">Settings</Link>.
        </p>
      </CardBody>
    </Card>
  );
}

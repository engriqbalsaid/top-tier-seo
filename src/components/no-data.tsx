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

/**
 * Shown when a report's database query fails, so a timeout or error is not mistaken for "no data yet". The message is
 * the database's own (e.g. "canceling statement due to statement timeout"); it never contains secrets.
 */
export function LoadFailed({ what, message }: { what: string; message: string }) {
  const timeout = /statement timeout|canceling statement/i.test(message);
  return (
    <Card>
      <CardBody className="py-10 text-center">
        <p className="text-sm font-medium text-ink-800">The {what} could not be loaded</p>
        <p className="mx-auto mt-1 max-w-lg text-sm text-ink-500">
          {timeout ? "The database took too long to work them out. Try again in a minute; if it keeps happening, the query needs to be made faster." : "The database returned an error."}
        </p>
        <p className="mx-auto mt-2 max-w-lg text-xs text-ink-400"><code>{message}</code></p>
      </CardBody>
    </Card>
  );
}

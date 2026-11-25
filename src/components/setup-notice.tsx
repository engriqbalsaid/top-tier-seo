import { Card, CardBody, CardHeader } from "@/components/ui";

/** Shown when the Supabase environment variables are missing. Nothing is mocked. */
export function SetupNotice() {
  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center px-4">
      <Card className="w-full">
        <CardHeader title="Setup required" description="The dashboard is not connected to its database yet." />
        <CardBody className="space-y-2 text-sm text-ink-700">
          <p>Add these environment variables on the server (Hostinger → your Node.js app → Environment variables), then redeploy:</p>
          <ul className="list-disc space-y-1 ps-5 font-mono text-xs">
            <li>NEXT_PUBLIC_SUPABASE_URL</li>
            <li>NEXT_PUBLIC_SUPABASE_ANON_KEY</li>
            <li>SUPABASE_SERVICE_ROLE_KEY</li>
          </ul>
          <p>See <span className="font-mono text-xs">docs/HOSTINGER.md</span> in the repository.</p>
        </CardBody>
      </Card>
    </main>
  );
}

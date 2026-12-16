import { LogOut } from "lucide-react";
import { signOut } from "@/app/actions/auth";
import { Sidebar } from "@/components/sidebar";
import { SetupNotice } from "@/components/setup-notice";
import { Badge } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { supabaseConfigured } from "@/lib/env";
import { currentSite, loadSites } from "@/lib/site";

// Every signed-in page is rendered per request: the layout checks the session and role on each request,
// so nothing under (app) may be prerendered at build time.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  if (!supabaseConfigured()) return <SetupNotice />;
  const { user, profile } = await requireUser();
  const [{ sites, error: sitesError }, site] = profile ? await Promise.all([loadSites(), currentSite()]) : [{ sites: [], error: null }, null];
  const option = (s: { id: string; short_name: string; domain: string }) => ({ id: s.id, short_name: s.short_name, domain: s.domain });

  const footer = (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs text-white">{profile?.email ?? user.email}</p>
        <Badge tone={profile ? "neutral" : "error"} className="mt-0.5 bg-ink-800 text-ink-300">{profile?.role ?? "no role"}</Badge>
      </div>
      <form action={signOut}>
        <button type="submit" aria-label="Sign out" title="Sign out" className="rounded-lg p-2 text-ink-300 hover:bg-ink-800 hover:text-white">
          <LogOut className="size-4" />
        </button>
      </form>
    </div>
  );

  return (
    <div className="min-h-screen">
      <Sidebar footer={footer} sites={sites.map(option)} current={site ? option(site) : null} />
      <main className="lg:ps-64">
        <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {profile && !site ? (
            <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">
              {sitesError ? (
                <>
                  <p>The list of websites could not be read from the database: <code className="break-all">{sitesError}</code></p>
                  <p>
                    Check that SQL 13 to 16 are applied (see <code>docs/SITES.md</code>). If they are, run{" "}
                    <code>notify pgrst, &apos;reload schema&apos;;</code> in the Supabase SQL Editor and reload this page.
                  </p>
                </>
              ) : sites.length ? (
                <p>The website chosen earlier is no longer available. Choose a website in the menu.</p>
              ) : (
                <p>No websites are visible to your account. Check that SQL 13 to 16 are applied (see <code>docs/SITES.md</code>).</p>
              )}
            </div>
          ) : profile ? children : (
            <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
              Your account has no role yet. Ask an administrator to give you access.
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

import type { Metadata } from "next";
import { supabaseConfigured } from "@/lib/env";
import { SetupNotice } from "@/components/setup-notice";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };
// Rendered per request so the "is Supabase configured?" check reflects the server's current environment.
export const dynamic = "force-dynamic";

export default function LoginPage() {
  if (!supabaseConfigured()) return <SetupNotice />;
  return (
    <main className="flex min-h-screen items-center justify-center bg-ink-950 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-3">
          <span className="grid size-10 place-items-center rounded-lg bg-primary font-bold text-white">TT</span>
          <div>
            <p className="font-semibold text-white">Top Tier SEO</p>
            <p className="text-xs text-ink-400">Private dashboard</p>
          </div>
        </div>
        <div className="rounded-xl bg-white p-6 shadow-xl">
          <h1 className="mb-4 text-lg font-semibold text-ink-950">Sign in</h1>
          <LoginForm />
        </div>
        <p className="mt-4 text-center text-xs text-ink-400">Accounts are created by an administrator.</p>
      </div>
    </main>
  );
}

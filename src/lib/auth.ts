import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

import { roleAtLeast, type Role } from "@/lib/roles";

export { roleAtLeast, type Role };

export interface Profile {
  id: string;
  email: string | null;
  full_name: string | null;
  role: Role;
}

/**
 * Signed-in user and profile for this request (memoised per request). Redirects to /login when signed out.
 * The session token's signature and expiry are verified with getClaims() (with Supabase's asymmetric signing keys this
 * needs no call to the Auth server, which made every page wait for an extra round trip); the profile query then runs
 * with that session, so Row Level Security still applies to everything the page reads.
 */
export const requireUser = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (!claims?.sub) redirect("/login");
  const user = { id: claims.sub, email: typeof claims.email === "string" ? claims.email : null };
  const { data: profile } = await supabase
    .from("profiles").select("id, email, full_name, role").eq("id", user.id).maybeSingle<Profile>();
  return { supabase, user, profile };
});

/** For server actions: returns the context, or an error message when the role is too low. */
export async function requireRole(min: Role) {
  const ctx = await requireUser();
  if (!roleAtLeast(ctx.profile?.role, min)) return { ...ctx, error: "You do not have permission to do that." as const };
  return { ...ctx, error: null };
}

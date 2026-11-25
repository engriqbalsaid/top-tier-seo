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

/** Signed-in user and profile for this request (memoised per request). Redirects to /login when signed out. */
export const requireUser = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) redirect("/login");
  const { data: profile } = await supabase
    .from("profiles").select("id, email, full_name, role").eq("id", data.user.id).maybeSingle<Profile>();
  return { supabase, user: data.user, profile };
});

/** For server actions: returns the context, or an error message when the role is too low. */
export async function requireRole(min: Role) {
  const ctx = await requireUser();
  if (!roleAtLeast(ctx.profile?.role, min)) return { ...ctx, error: "You do not have permission to do that." as const };
  return { ...ctx, error: null };
}

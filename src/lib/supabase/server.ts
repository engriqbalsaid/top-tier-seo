import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { currentSiteId } from "@/lib/site";
import { SITE_HEADER } from "@/lib/site-scope";

/**
 * Session-scoped client: runs with the signed-in user's JWT, so Row Level Security applies. It sends the current
 * website (site cookie) in the x-company-id header, and RLS limits every row to that site.
 */
export async function createClient() {
  const cookieStore = await cookies();
  const siteId = await currentSiteId();
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    global: { headers: { [SITE_HEADER]: siteId } },
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll(list) {
        try {
          list.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
        } catch {
          // Called from a Server Component, where cookies are read-only. src/proxy.ts refreshes the session.
        }
      },
    },
  });
}

"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { SITE_COOKIE, listSites } from "@/lib/site";
import { SITE_ID_RE } from "@/lib/site-scope";

const ONE_YEAR = 60 * 60 * 24 * 365;

/**
 * Switches the website the portal works on. Any signed-in user with a role may work on every site.
 * The choice is kept in an HTTP-only cookie; the next page then reads and writes that site's data only.
 */
export async function switchSite(formData: FormData): Promise<void> {
  const { profile } = await requireUser();
  // Site ids are fixed ids such as 00000000-0000-0000-0000-000000000002, not random (version 4) UUIDs, so zod's
  // z.uuid() rejects them; SITE_ID_RE is the format the rest of the portal uses for site ids.
  const id = String(formData.get("site") ?? "").toLowerCase();
  const sites = profile ? await listSites() : [];
  if (!SITE_ID_RE.test(id) || !sites.some((s) => s.id === id)) redirect("/");
  (await cookies()).set(SITE_COOKIE, id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: ONE_YEAR });
  // the module page the user was on (a detail page of the old site, e.g. /content/<page id>, does not exist on the new one)
  const from = String(formData.get("from") ?? "/");
  const section = /^\/[a-z-]+/.exec(from)?.[0] ?? "/";
  redirect(section);
}

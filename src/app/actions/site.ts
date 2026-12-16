"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { SITE_COOKIE, listSites } from "@/lib/site";

const ONE_YEAR = 60 * 60 * 24 * 365;

/**
 * Switches the website the portal works on. Any signed-in user with a role may work on every site.
 * The choice is kept in an HTTP-only cookie; the next page then reads and writes that site's data only.
 */
export async function switchSite(formData: FormData): Promise<void> {
  const { profile } = await requireUser();
  const id = z.uuid().safeParse(formData.get("site"));
  const sites = profile ? await listSites() : [];
  if (!id.success || !sites.some((s) => s.id === id.data)) redirect("/");
  (await cookies()).set(SITE_COOKIE, id.data, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: ONE_YEAR });
  // the module page the user was on (a detail page of the old site, e.g. /content/<page id>, does not exist on the new one)
  const from = String(formData.get("from") ?? "/");
  const section = /^\/[a-z-]+/.exec(from)?.[0] ?? "/";
  redirect(section);
}

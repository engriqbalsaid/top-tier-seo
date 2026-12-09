import { NextResponse } from "next/server";
import { disavowFile, type DisavowRow } from "@/lib/seo/disavow";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/** disavow.txt for Google's disavow links tool. Signed-in users with a role only (RLS applies). Nothing is uploaded. */
export async function GET() {
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userId).maybeSingle();
  if (!profile?.role) return NextResponse.json({ error: "Your account has no role yet" }, { status: 403 });

  const [{ data, error }, { data: settings }] = await Promise.all([
    supabase.rpc("disavow_list"),
    supabase.from("seo_settings").select("site_url").maybeSingle(),
  ]);
  if (error) return NextResponse.json({ error: "Could not build the list" }, { status: 500 });
  const date = new Date().toISOString().slice(0, 10);
  const site = (settings?.site_url as string | undefined) ?? "the site";
  return new NextResponse(disavowFile((data ?? []) as DisavowRow[], { site, date }), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-disposition": `attachment; filename="disavow-${date}.txt"`,
      "cache-control": "no-store",
    },
  });
}

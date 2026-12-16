import { NextResponse, type NextRequest } from "next/server";
import { currentSite } from "@/lib/site";
import { filterOpportunities, opportunitiesCsv, parseOppFilters } from "@/lib/seo/opportunities";
import { loadOpportunities, parsePeriod } from "@/lib/seo/opportunities-data";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/** CSV of the growth opportunities with the same filters as the page. Signed-in users with a role only (RLS applies). */
export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", userId).maybeSingle();
  if (!profile?.role) return NextResponse.json({ error: "Your account has no role yet" }, { status: 403 });

  const sp = Object.fromEntries(req.nextUrl.searchParams);
  const period = parsePeriod(sp.period);
  const { last, to, list } = await loadOpportunities(supabase, period, (await currentSite())?.brand_names);
  if (!last) return NextResponse.json({ error: "No Search Console data yet" }, { status: 404 });
  const csv = opportunitiesCsv(filterOpportunities(list, parseOppFilters(sp)));
  return new NextResponse("﻿" + csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="seo-opportunities-${to}.csv"`,
      "cache-control": "no-store",
    },
  });
}

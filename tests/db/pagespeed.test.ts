import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let viewer: string;
let home: string, ac: string, old: string, quiet: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const SITE = "https://www.toptiertechservices.com";

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  const page = async (path: string, type: string, inSitemap = true) => (await q<{ id: string }>(
    "insert into public.seo_pages (url, path, locale, page_type, in_sitemap) values ($1, $2, 'en', $3, $4) returning id", [SITE + path, path, type, inSitemap]))[0].id;
  home = await page("/", "home");
  ac = await page("/services/ac", "service");
  quiet = await page("/services/quiet", "service");
  old = await page("/old-ac", "static", false);   // not in the sitemap: never tested, even with impressions
  const imp = (id: string, date: string, n: number) => q("insert into public.gsc_daily_page (date, page_id, clicks, impressions, position) values ($1, $2, 1, $3, 5)", [date, id, n]);
  await imp(ac, "2026-11-20", 700); await imp(ac, "2026-11-21", 300);
  await imp(home, "2026-11-21", 400);
  await imp(old, "2026-11-21", 5000);
  await imp(home, "2026-09-01", 99999);   // outside the period
});

const result = (extra: Record<string, unknown> = {}) => ({
  performance_score: 72, lcp_ms: 2100, cls: 0.04, inp_ms: 150, source: "field", impressions: 1000,
  lab: { lcp_ms: 3900, cls: 0.02, tbt_ms: 310 }, field: { scope: "url", lcp_ms: 2100, cls: 0.04, inp_ms: 150, fcp_ms: 1200, category: "FAST" }, ...extra,
});

describe("pagespeed for the top pages", () => {
  it("picks live sitemap pages by impressions in the period", async () => {
    const rows = await asUser(viewer, () => q<{ path: string; impressions: string; tested_at: string | null }>(
      "select path, impressions, tested_at from public.pagespeed_targets('2026-10-30', '2026-11-26', 50)"));
    expect(rows.map((r) => [r.path, Number(r.impressions)])).toEqual([["/services/ac", 1000], ["/", 400], ["/services/quiet", 0]]);
    expect(rows.every((r) => r.tested_at === null)).toBe(true);
    const top1 = await asUser(viewer, () => q<{ path: string }>("select path from public.pagespeed_targets('2026-10-30', '2026-11-26', 1)"));
    expect(top1.map((r) => r.path)).toEqual(["/services/ac"]);
  });

  it("records real-user and lab data separately and returns the latest result", async () => {
    await svc(() => q("select public.record_pagespeed($1, $2::jsonb)", [ac, JSON.stringify(result({ performance_score: 40 }))]));
    await svc(() => q("select public.record_pagespeed($1, $2::jsonb)", [ac, JSON.stringify(result())]));
    await svc(() => q("select public.record_pagespeed($1, $2::jsonb)", [home, JSON.stringify(result({ source: "lab", lcp_ms: 3900, inp_ms: null,
      field: { scope: "origin", lcp_ms: 2600, cls: 0.05, inp_ms: 210, fcp_ms: null, category: "AVERAGE" } }))]));
    await db.query("update public.pagespeed_results set tested_at = now() - interval '1 day' where performance_score = 40");

    const [p] = await q<{ performance_score: string; lcp_ms: number; cwv_source: string; cwv_field_scope: string; psi_tested_at: string | null }>(
      "select performance_score, lcp_ms, cwv_source, cwv_field_scope, psi_tested_at from public.seo_pages where id = $1", [home]);
    expect(p).toMatchObject({ lcp_ms: 3900, cwv_source: "lab", cwv_field_scope: "origin" });
    expect(p.psi_tested_at).not.toBeNull();

    const rows = await asUser(viewer, () => q<Record<string, unknown>>(
      "select path, performance_score, lab_lcp_ms, lab_tbt_ms, field_scope, field_lcp_ms, field_inp_ms, field_category from public.pagespeed_targets('2026-10-30', '2026-11-26', 50)"));
    expect(rows[0]).toMatchObject({ path: "/services/ac", lab_lcp_ms: 3900, lab_tbt_ms: 310, field_scope: "url", field_lcp_ms: 2100, field_inp_ms: 150, field_category: "FAST" });
    expect(Number(rows[0].performance_score)).toBe(72);
    expect(rows[1]).toMatchObject({ path: "/", field_scope: "origin", field_lcp_ms: 2600, field_category: "AVERAGE" });
    expect(rows[2]).toMatchObject({ path: "/services/quiet", field_scope: null, performance_score: null });
    const [{ n }] = await q<{ n: number }>("select count(*)::int as n from public.pagespeed_results where page_id = $1", [ac]);
    expect(n).toBe(2);
  });

  it("lets only the server record results; signed-in users can read them, anon cannot", async () => {
    await expect(asUser(viewer, () => q("select public.record_pagespeed($1, $2::jsonb)", [quiet, JSON.stringify(result())]))).rejects.toThrow(/permission denied/);
    await expect(asUser(viewer, () => q("insert into public.pagespeed_results (page_id) values ($1)", [quiet]))).rejects.toThrow(/permission denied|row-level security/);
    expect((await asUser(viewer, () => q("select id from public.pagespeed_results"))).length).toBe(3);
    expect(await as(db, "anon", null, () => q("select id from public.pagespeed_results")).catch(() => [])).toEqual([]);
    await expect(as(db, "anon", null, () => q("select * from public.pagespeed_targets('2026-10-30', '2026-11-26', 50)"))).rejects.toThrow(/permission denied/);
    await expect(svc(() => q("select public.record_pagespeed($1, $2::jsonb)", [quiet, JSON.stringify(result({ field: { scope: "page" } }))]))).rejects.toThrow(/check/);
  });
});

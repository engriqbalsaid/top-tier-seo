import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

const SITE = "https://www.toptiertechservices.com";
let db: PGlite;
let editor: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const json = (v: unknown) => JSON.stringify(v);
const page = (path: string, page_type = "service") => ({ url: SITE + path, path, locale: "en", page_type });

interface Opp { query_id: string; query: string; clicks: string; impressions: string; avg_position: string; path: string | null;
  page_count: number; in_title: boolean | null; in_text: boolean | null; status: string; status_note: string | null }

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  const qp = [
    { ...page("/services/ac-repair"), date: "2026-11-10", query: "ac repair dubai", query_locale: "en", clicks: 0, impressions: 400, position: 14 },
    { ...page("/blog/ac-tips", "blog"), date: "2026-11-10", query: "ac repair dubai", query_locale: "en", clicks: 0, impressions: 20, position: 30 },
    { ...page("/services/painting"), date: "2026-11-10", query: "villa painting cost", query_locale: "en", clicks: 0, impressions: 8, position: 40 },
  ];
  await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json(qp)]));
  await svc(() => q("select public.ingest_gsc('query', $1::jsonb)", [json([
    { date: "2026-11-10", query: "ac repair dubai", query_locale: "en", clicks: 0, impressions: 300, position: 14 },
    { date: "2026-11-11", query: "ac repair dubai", query_locale: "en", clicks: 0, impressions: 100, position: 18 },
    { date: "2026-11-10", query: "villa painting cost", query_locale: "en", clicks: 0, impressions: 8, position: 40 },
  ])]));
  await q("update public.seo_pages set title = 'AC Repair in Dubai | Top Tier', h1 = 'AC repair' where path = '/services/ac-repair'");
});

describe("growth opportunities", () => {
  it("lists queries above the impression floor with their top page, on-page match and default status", async () => {
    const rows = await as(db, "authenticated", viewer, () => q<Opp>("select * from public.growth_opportunities('2026-11-01', '2026-11-30', 10)"));
    expect(rows.map((r) => r.query)).toEqual(["ac repair dubai"]);
    const [r] = rows;
    expect([Number(r.impressions), Number(r.clicks), Number(r.avg_position)]).toEqual([400, 0, 15]);
    expect([r.path, r.page_count, r.in_title, r.in_text, r.status]).toEqual(["/services/ac-repair", 2, true, null, "new"]);
  });

  it("gives this site's CTR by rounded position", async () => {
    const rows = await as(db, "authenticated", viewer, () => q<{ pos: number; impressions: string }>("select * from public.gsc_ctr_by_position('2026-11-01', '2026-11-30')"));
    expect(rows.map((r) => [r.pos, Number(r.impressions)])).toEqual([[14, 300], [18, 100], [21, 8]]);
  });

  it("lets editors set a status, not viewers or anonymous visitors", async () => {
    const [{ query_id }] = await q<{ query_id: string }>("select id as query_id from public.gsc_queries where query = 'ac repair dubai'");
    await expect(as(db, "authenticated", viewer, () => q("insert into public.seo_opportunity_status (query_id, status) values ($1, 'planned')", [query_id])))
      .rejects.toThrow(/row-level security/);
    await expect(as(db, "anon", null, () => q("select * from public.growth_opportunities('2026-11-01', '2026-11-30', 10)"))).rejects.toThrow();
    await as(db, "authenticated", editor, () => q(
      "insert into public.seo_opportunity_status (query_id, status, note, updated_by) values ($1, 'in_progress', 'title rewrite', $2) " +
      "on conflict (company_id, query_id) do update set status = excluded.status, note = excluded.note", [query_id, editor]));
    await expect(q("update public.seo_opportunity_status set status = 'maybe'")).rejects.toThrow();
    const [r] = await as(db, "authenticated", viewer, () => q<Opp>("select * from public.growth_opportunities('2026-11-01', '2026-11-30', 10)"));
    expect([r.status, r.status_note]).toEqual(["in_progress", "title rewrite"]);
    await as(db, "authenticated", editor, () => q("delete from public.seo_opportunity_status"));
    expect(await q("select count(*)::int as n from public.seo_opportunity_status")).toEqual([{ n: 1 }]);   // only admins delete
  });
});

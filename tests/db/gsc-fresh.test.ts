import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const range = (who: string) => as(db, "authenticated", who, () => q<{ r: Record<string, unknown> }>("select public.google_data_range() as r"));

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
});

describe("preliminary Search Console days", () => {
  it("are unknown until the first fresh import", async () => {
    const [{ r }] = await range(viewer);
    expect(r).toHaveProperty("gsc_incomplete_from", null);
  });

  it("are recorded by the runner only, and shown to every role", async () => {
    await expect(as(db, "authenticated", admin, () => q("select public.set_gsc_incomplete_from('2026-12-06')"))).rejects.toThrow();
    await expect(as(db, "authenticated", admin, () => q("insert into public.gsc_sync_state (incomplete_from) values ('2026-12-06')"))).rejects.toThrow();
    await as(db, "service_role", null, () => q("select public.set_gsc_incomplete_from('2026-12-06')"));
    expect((await range(viewer))[0].r.gsc_incomplete_from).toBe("2026-12-06");
    await as(db, "service_role", null, () => q("select public.set_gsc_incomplete_from(null)"));
    expect((await range(admin))[0].r.gsc_incomplete_from).toBeNull();
    expect(await q("select count(*)::int as n from public.gsc_sync_state")).toEqual([{ n: 1 }]);
  });

  it("end periods on the last final day, so 'last 28 days' matches the Search Console screen", async () => {
    // Real daily clicks for 9 Nov – 8 Dec 2026; Google's figures for 7 and 8 Dec were still preliminary.
    const clicks = [8,3,6,8,6,3,4,12,7,11,7,3,8,0,11,5,5,10,10,4,8,5,1,8,13,6,5,7,15,7];
    const day = (i: number) => new Date(Date.UTC(2026, 10, 9 + i)).toISOString().slice(0, 10);
    const rows = clicks.map((c, i) => ({ date: day(i), device: "MOBILE", clicks: c, impressions: 1000, position: 20 }));
    await as(db, "service_role", null, async () => {
      await q("select public.ingest_gsc('site', $1::jsonb)", [JSON.stringify(rows)]);
      await q("select public.set_gsc_incomplete_from('2026-12-07')");
    });
    const { r } = (await range(viewer))[0];
    expect(r).toMatchObject({ gsc_last: "2026-12-06", gsc_latest: "2026-12-08", gsc_incomplete_from: "2026-12-07" });
    const [{ s }] = await as(db, "authenticated", viewer, () =>
      q<{ s: { clicks: number } }>("select public.gsc_summary('2026-11-09', $1::date) as s", [r.gsc_last]));
    expect(Number(s.clicks)).toBe(184); // Search Console's "Last 28 days" (9 Nov – 6 Dec); ending on 8 Dec gives 195

    // once everything imported is final, the newest day is the period end again
    await as(db, "service_role", null, () => q("select public.set_gsc_incomplete_from(null)"));
    expect((await range(viewer))[0].r).toMatchObject({ gsc_last: "2026-12-08", gsc_latest: "2026-12-08" });
  });
});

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
});

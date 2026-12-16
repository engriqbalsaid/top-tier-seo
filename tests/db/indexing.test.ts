import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
});

describe("index submissions", () => {
  it("are written by the server and readable, but not writable, by users", async () => {
    await as(db, "service_role", null, () => q("insert into public.index_submissions (url, channel, status, http_status) values ('https://www.toptiertechservices.com/sitemap.xml', 'google_sitemap', 'sent', 200)"));
    expect((await as(db, "authenticated", viewer, () => q("select * from public.index_submissions"))).length).toBe(1);
    for (const user of [admin, viewer]) {
      await as(db, "authenticated", user, () =>
        expect(db.query("insert into public.index_submissions (url, channel, status) values ('https://x', 'indexnow', 'sent')")).rejects.toThrow());
      await as(db, "authenticated", user, async () => {
        await q("delete from public.index_submissions");
        await q("update public.index_submissions set status = 'failed'");
      });
    }
    expect(await q("select status from public.index_submissions")).toEqual([{ status: "sent" }]);
  });

  it("accept only the allowed channels", async () => {
    await as(db, "service_role", null, () =>
      expect(db.query("insert into public.index_submissions (url, channel, status) values ('https://x', 'google_indexing_api', 'sent')")).rejects.toThrow(/check/));
  });

  it("have a disabled scheduled job", async () => {
    expect(await q("select enabled, module, schedule from public.scheduled_tasks where company_id = public.default_company_id() and task_key = 'index_submit'"))
      .toEqual([{ enabled: false, module: "indexing", schedule: "30 3 * * *" }]);
  });
});

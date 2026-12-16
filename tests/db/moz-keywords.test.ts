import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
});

describe("keyword ideas from Moz", () => {
  it("switches the Google Ads job off and keeps its row", async () => {
    expect(await q("select enabled, description from public.scheduled_tasks where company_id = public.default_company_id() and task_key = 'google_ads_keywords'"))
      .toEqual([{ enabled: false, description: expect.stringMatching(/Moz/) }]);
  });

  it("stores Moz ideas with their source, difficulty and market; older ideas count as Google Ads", async () => {
    await svc(() => q("insert into public.keyword_ideas (keyword, normalized, locale, avg_monthly_searches) values ('old', 'old', 'en', 90)"));
    await svc(() => q("insert into public.keyword_ideas (keyword, normalized, locale, source, market, avg_monthly_searches, difficulty) " +
      "values ('ac repair marina', 'ac repair marina', 'en', 'moz', 'en-US', 70, 25)"));
    expect(await q("select normalized, source, market, difficulty::float as difficulty from public.keyword_ideas order by normalized")).toEqual([
      { normalized: "ac repair marina", source: "moz", market: "en-US", difficulty: 25 },
      { normalized: "old", source: "google_ads", market: null, difficulty: null },
    ]);
  });

  it("rejects bad values", async () => {
    for (const [col, val] of [["source", "bing"], ["difficulty", 101], ["market", "usa"]] as const) {
      await expect(svc(() => q(`insert into public.keyword_ideas (keyword, normalized, locale, ${col}) values ('x', 'x', 'en', $1)`, [val]))).rejects.toThrow();
    }
  });

  it("lets editors read and track ideas, viewers only read, and nobody but the runner insert", async () => {
    expect(await as(db, "authenticated", viewer, () => q("select count(*)::int as n from public.keyword_ideas"))).toEqual([{ n: 2 }]);
    await expect(as(db, "authenticated", editor, () => q("insert into public.keyword_ideas (keyword, normalized, locale, source) values ('y', 'y', 'en', 'moz')"))).rejects.toThrow();
    const done = await as(db, "authenticated", editor, () => q("update public.keyword_ideas set status = 'tracked' where normalized = 'ac repair marina' returning id"));
    expect(done).toHaveLength(1);
    const none = await as(db, "authenticated", viewer, () => q("update public.keyword_ideas set status = 'dismissed' where normalized = 'old' returning id"));
    expect(none).toHaveLength(0);
  });
});

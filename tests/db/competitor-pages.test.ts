import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const kw: Record<string, string> = {};
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const ME = "toptiertechservices.com";

const row = (k: string, checked_on: string, domains: string[]) => ({
  keyword_id: kw[k], checked_on, device: "desktop", position: domains.indexOf(ME) + 1 || null, ranking_url: null, serp_features: [],
  results: domains.map((d, i) => ({ position: i + 1, url: `https://${d}/p`, domain: d, title: d, snippet: null, own: d === ME })),
});

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  for (const [k, tracked] of [["ac repair dubai", true], ["plumber dubai", true], ["painting dubai", false], ["pool repair dubai", true]] as const) {
    [{ id: kw[k] }] = await q<{ id: string }>("insert into public.seo_keywords (keyword, locale, tracked) values ($1, 'en', $2) returning id", [k, tracked]);
  }
  await svc(() => q("select public.ingest_rankings($1::jsonb)", [JSON.stringify([
    // an older check is ignored
    row("ac repair dubai", day(-2), ["old.ae", ME]),
    row("ac repair dubai", day(0), ["a.ae", "facebook.com", "b.ae", "c.ae", "d.ae", "e.ae", "f.ae", ME, "g.ae"]),
    row("plumber dubai", day(0), ["p1.ae", ME, "p2.ae"]),
    row("painting dubai", day(0), ["x.ae", ME]),       // not tracked
    row("pool repair dubai", day(0), [ME, "z.ae"]),    // nobody above us
  ])]));
});

describe("pages to compare", () => {
  it("takes Google's top 3 and the 2 just above us, without directories, plus our page", async () => {
    const rows = await asUser(viewer, () => q<{ keyword: string; position: number; domain: string; own: boolean }>(
      "select keyword, position, domain, own from public.competitor_compare_targets(7, 3, 2)"));
    expect(rows.map((r) => [r.keyword, r.position, r.domain, r.own])).toEqual([
      ["ac repair dubai", 1, "a.ae", false],
      ["ac repair dubai", 3, "b.ae", false],
      ["ac repair dubai", 4, "c.ae", false],
      ["ac repair dubai", 6, "e.ae", false],
      ["ac repair dubai", 7, "f.ae", false],
      ["ac repair dubai", 8, ME, true],
      ["plumber dubai", 1, "p1.ae", false],
      ["plumber dubai", 2, ME, true],
    ].sort((x, y) => (kw[x[0] as string] < kw[y[0] as string] ? -1 : kw[x[0] as string] > kw[y[0] as string] ? 1 : 0)));
  });
});

describe("pages to compare for one keyword", () => {
  it("limits the list to the keyword asked for", async () => {
    const rows = await asUser(viewer, () => q<{ domain: string }>("select domain from public.competitor_compare_targets(7, 3, 2, $1)", [kw["plumber dubai"]]));
    expect(rows.map((r) => r.domain)).toEqual(["p1.ae", ME]);
    expect(await asUser(viewer, () => q("select * from public.competitor_compare_targets(7, 3, 2, $1)", [kw["pool repair dubai"]]))).toEqual([]);
  });
});

describe("measured pages and analyses", () => {
  it("are readable by signed-in users and written only by the server", async () => {
    await svc(() => q(`insert into public.competitor_pages (url, domain, title, word_count, schema_types, headings)
      values ('https://a.ae/p', 'a.ae', 'A', 1200, '{FAQPage}', '[{"level":2,"text":"Prices"}]')`));
    expect(await asUser(viewer, () => q("select url, word_count from public.competitor_pages"))).toEqual([{ url: "https://a.ae/p", word_count: 1200 }]);
    await expect(asUser(editor, () => q("insert into public.competitor_pages (url, domain) values ('https://b.ae/p', 'b.ae')"))).rejects.toThrow();
    await asUser(editor, () => q("update public.competitor_pages set title = 'changed'"));
    expect(await q("select title from public.competitor_pages")).toEqual([{ title: "A" }]);

    await svc(() => q("insert into public.competitor_analyses (keyword_id, summary, missing_topics) values ($1, 'They answer prices', '{Prices}')", [kw["ac repair dubai"]]));
    expect(await asUser(viewer, () => q("select summary from public.competitor_analyses"))).toEqual([{ summary: "They answer prices" }]);
    await expect(asUser(editor, () => q("insert into public.competitor_analyses (keyword_id) values ($1)", [kw["plumber dubai"]]))).rejects.toThrow();
    await expect(asUser(viewer, () => q("insert into public.competitor_analyses (keyword_id) values ($1)", [kw["plumber dubai"]]))).rejects.toThrow();
  });

  it("adds the weekly job, switched off", async () => {
    expect(await q("select task_key, enabled, schedule from public.scheduled_tasks where company_id = public.default_company_id() and task_key = 'competitor_pages'"))
      .toEqual([{ task_key: "competitor_pages", enabled: false, schedule: "30 3 * * 1" }]);
  });
});

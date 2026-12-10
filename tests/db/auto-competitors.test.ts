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
const TODAY = day(0);

type R = { position: number; domain: string; own?: boolean };
const row = (k: string, checked_on: string, results: R[]) => ({
  keyword_id: kw[k], checked_on, device: "desktop", position: results.find((r) => r.own)?.position ?? null, ranking_url: null, serp_features: [],
  results: results.map((r) => ({ position: r.position, url: `https://${r.domain}/${k.replace(/\s+/g, "-")}`, domain: r.domain,
    title: `${r.domain} title`, snippet: null, own: !!r.own })),
});
const ingest = (rows: unknown[]) => svc(() => q("select public.ingest_rankings($1::jsonb)", [JSON.stringify(rows)]));
const ME = "toptiertechservices.com";

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  for (const k of ["ac repair dubai", "ac cleaning dubai", "villa painting dubai", "pool repair dubai", "plumber dubai"]) {
    [{ id: kw[k] }] = await q<{ id: string }>("insert into public.seo_keywords (keyword, locale, tracked) values ($1, 'en', true) returning id", [k]);
  }
  await asUser(editor, () => q("insert into public.competitor_ignored_domains (domain) values ('ignored.ae')"));

  await ingest([
    // an older check of the same keyword is ignored: only the latest check counts
    row("ac repair dubai", day(-5), [{ position: 1, domain: "oldrival.ae" }, { position: 2, domain: ME, own: true }]),
    row("ac repair dubai", TODAY, [{ position: 1, domain: "rival.ae" }, { position: 2, domain: "facebook.com" }, { position: 3, domain: "smallco.ae" },
      { position: 4, domain: "ignored.ae" }, { position: 6, domain: ME, own: true }, { position: 7, domain: "below.ae" }]),
    row("ac cleaning dubai", TODAY, [{ position: 2, domain: "rival.ae" }, { position: 3, domain: "m.facebook.com" }, { position: 4, domain: "ignored.ae" },
      { position: 5, domain: ME, own: true }, { position: 9, domain: "below.ae" }]),
    row("villa painting dubai", TODAY, [{ position: 1, domain: "facebook.com" }, { position: 3, domain: "ignored.ae" }, { position: 4, domain: "rival.ae" },
      { position: 8, domain: ME, own: true }, { position: 9, domain: "rival.ae" }]),
    row("pool repair dubai", TODAY, [{ position: 1, domain: ME, own: true }, { position: 2, domain: "rival.ae" }]),
    // we do not rank here, so nobody is "above" us
    row("plumber dubai", TODAY, [{ position: 1, domain: "bigsite.com" }, { position: 2, domain: "rival.ae" }]),
    // older than 120 days: removed straight away
    row("plumber dubai", day(-200), [{ position: 1, domain: "ancient.ae" }]),
  ]);
});

describe("Google results and competitor candidates", () => {
  it("keeps every result, replaces a re-checked day and removes results older than 120 days", async () => {
    const [{ n }] = await q<{ n: number }>("select count(*)::int as n from public.serp_results where keyword_id = $1 and checked_on = $2", [kw["ac repair dubai"], TODAY]);
    expect(n).toBe(6);
    expect(await q("select 1 from public.serp_results where domain = 'ancient.ae'")).toEqual([]);
    await ingest([row("pool repair dubai", TODAY, [{ position: 1, domain: ME, own: true }, { position: 3, domain: "rival.ae" }])]);
    expect(await q("select position, domain from public.serp_results where keyword_id = $1 order by position", [kw["pool repair dubai"]]))
      .toEqual([{ position: 1, domain: ME }, { position: 3, domain: "rival.ae" }]);
    // a row without results (older runner) leaves stored results alone
    await svc(() => q("select public.ingest_rankings($1::jsonb)", [JSON.stringify([{ keyword_id: kw["pool repair dubai"], checked_on: TODAY, position: 1, serp_features: [] }])]));
    expect(await q("select 1 from public.serp_results where keyword_id = $1", [kw["pool repair dubai"]])).toHaveLength(2);
  });

  it("lists domains above our page on keywords where we rank, latest check only", async () => {
    const rows = await asUser(viewer, () => q<{ domain: string; keywords_above: number; best_position: number; keywords: string[]; is_directory: boolean; ignored: boolean; competitor_id: string | null }>(
      "select domain, keywords_above, best_position, keywords, is_directory, ignored, competitor_id from public.competitor_candidates(28)"));
    expect(rows.map((r) => [r.domain, r.keywords_above, r.best_position, r.is_directory, r.ignored])).toEqual([
      ["rival.ae", 3, 1, false, false],
      ["ignored.ae", 3, 3, false, true],
      ["facebook.com", 2, 1, true, false],
      ["m.facebook.com", 1, 3, true, false],
      ["smallco.ae", 1, 3, false, false],
    ]);
    // rival.ae counts once on villa painting (its best result there), and its keywords are best position first
    expect(rows.find((r) => r.domain === "rival.ae")?.keywords).toEqual(["ac repair dubai", "ac cleaning dubai", "villa painting dubai"]);
    expect(rows.some((r) => ["oldrival.ae", "below.ae", "bigsite.com", ME].includes(r.domain))).toBe(false);
  });
});

describe("adding competitors automatically", () => {
  it("adds strong candidates only, never directories or ignored domains, and respects the cap", async () => {
    const added = await svc(() => q<{ domain: string; keywords_above: number }>("select domain, keywords_above from public.auto_add_competitors(10, 3, 28)"));
    expect(added).toEqual([{ domain: "rival.ae", keywords_above: 3 }]);
    const [c] = await q<{ id: string; source: string; active: boolean; found_at: string | null }>("select id, source, active, found_at from public.competitors where domain = 'rival.ae'");
    expect(c).toMatchObject({ source: "auto", active: true });
    expect(c.found_at).not.toBeNull();
    // running again adds nothing new
    expect(await svc(() => q("select * from public.auto_add_competitors(10, 3, 28)"))).toEqual([]);
    // the cap counts automatically added competitors (paused ones too)
    expect(await svc(() => q("select * from public.auto_add_competitors(1, 1, 28)"))).toEqual([]);
    await q("update public.competitors set active = false where domain = 'rival.ae'");
    expect(await svc(() => q("select * from public.auto_add_competitors(1, 1, 28)"))).toEqual([]);
    // ignoring it frees its place; the next one (smallco.ae, 1 keyword) is added with a lower threshold
    await asUser(editor, () => q("insert into public.competitor_ignored_domains (domain) values ('rival.ae')"));
    expect((await svc(() => q<{ domain: string }>("select domain from public.auto_add_competitors(1, 1, 28)"))).map((r) => r.domain)).toEqual(["smallco.ae"]);
    // nothing was deleted
    expect(await q("select domain, source from public.competitors order by domain")).toEqual([{ domain: "rival.ae", source: "auto" }, { domain: "smallco.ae", source: "auto" }]);
    // a manually added competitor keeps source 'manual'
    await asUser(editor, () => q("insert into public.competitors (domain) values ('manual.ae')"));
    expect(await q("select source from public.competitors where domain = 'manual.ae'")).toEqual([{ source: "manual" }]);
  });

  it("fills in a competitor's positions from stored results (editors and the server only)", async () => {
    const [{ id }] = await q<{ id: string }>("select id from public.competitors where domain = 'rival.ae'");
    const [{ n }] = await asUser(editor, () => q<{ n: number }>("select public.backfill_competitor_positions($1, 28) as n", [id]));
    expect(n).toBe(5); // ac repair, ac cleaning, villa painting (best of 4 and 9), pool repair, plumber
    expect(await q("select position from public.competitor_keyword_positions where competitor_id = $1 and keyword_id = $2", [id, kw["villa painting dubai"]]))
      .toEqual([{ position: 4 }]);
    // subdomains count for the competitor's domain
    const [{ id: fb }] = await asUser(editor, () => q<{ id: string }>("insert into public.competitors (domain) values ('facebook.com') returning id"));
    const [{ n: m }] = await svc(() => q<{ n: number }>("select public.backfill_competitor_positions($1, 28) as n", [fb]));
    expect(m).toBe(3);
    await expect(asUser(viewer, () => q("select public.backfill_competitor_positions($1, 28)", [id]))).rejects.toThrow(/not allowed/);
  });

  it("keeps results readable but not writable for signed-in users, and the add function server-only", async () => {
    expect((await asUser(viewer, () => q("select 1 from public.serp_results limit 1"))).length).toBe(1);
    await expect(asUser(editor, () => q("insert into public.serp_results (keyword_id, checked_on, position, url, domain) values ($1, $2, 50, 'https://x.ae/', 'x.ae')",
      [kw["plumber dubai"], TODAY]))).rejects.toThrow();
    await expect(asUser(editor, () => q("select * from public.auto_add_competitors(10, 3, 28)"))).rejects.toThrow(/permission denied/);
    await expect(asUser(viewer, () => q("insert into public.competitor_ignored_domains (domain) values ('nope.ae')"))).rejects.toThrow();
    await asUser(editor, () => q("delete from public.competitor_ignored_domains where domain = 'ignored.ae'"));
    expect(await q("select domain from public.competitor_ignored_domains order by domain")).toEqual([{ domain: "rival.ae" }]);
  });
});

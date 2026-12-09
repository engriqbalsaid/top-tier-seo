import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, editor: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  await svc(() => q("select public.ingest_referring_domains($1::jsonb, '2026-11-20', true)", [JSON.stringify([
    { domain: "goodnews.ae", domain_authority: 45, spam_score: 2, links_count: 3 },
    { domain: "spammy.com", domain_authority: 12, spam_score: 41, links_count: 5 },
    { domain: "cheap-links.cfd", domain_authority: 3, spam_score: 5, links_count: 1 },
    { domain: "best-seo-dubai.net", domain_authority: 8, spam_score: 10, links_count: 2 },
    { domain: "seoul-food.kr", domain_authority: 30, spam_score: 1, links_count: 1 },
    { domain: "footerlinks.org", domain_authority: 9, spam_score: 8, links_count: 450 },
  ])]));
  const comps = await q<{ id: string }>("insert into public.competitors (domain) values ('a.ae'), ('b.ae'), ('c.ae') returning id");
  for (const [i, c] of comps.entries()) {
    const rows = [{ domain: "dubai-directory.ae", domain_authority: 40, spam_score: 3 }, { domain: "web-network.info", domain_authority: 4, spam_score: 9 },
      { domain: "links.shop", domain_authority: 30, spam_score: 2 }, ...(i < 2 ? [{ domain: "trade-mag.com", domain_authority: 50, spam_score: 1 }] : [])];
    await svc(() => q("select public.ingest_competitor_linking_domains($1, $2::jsonb, '2026-11-20')", [c.id, JSON.stringify(rows)]));
  }
});

describe("toxic backlinks", () => {
  it("flags each rule with its reason and leaves normal domains alone", async () => {
    const t = await asUser(viewer, () => q<{ domain: string; reasons: string[] }>("select domain, reasons from public.toxic_backlinks()"));
    expect(Object.fromEntries(t.map((r) => [r.domain, r.reasons]))).toEqual({
      "spammy.com": ["spam_score"], "cheap-links.cfd": ["spam_tld"], "best-seo-dubai.net": ["seo_in_name"], "footerlinks.org": ["link_farm"],
    });
    const [{ r }] = await q<{ r: string[] }>("select public.backlink_toxicity('backlinkz.site', 35, 5, 200, 4) as r");
    expect(r).toEqual(["spam_score", "spam_tld", "seo_in_name", "link_farm", "pbn_pattern"]);
  });

  it("builds the disavow list from flagged domains, minus 'keep', plus manual 'disavow'", async () => {
    await asUser(editor, () => q("insert into public.backlink_domain_reviews (domain, decision, note) values ('footerlinks.org', 'keep', 'our supplier, footer link is fine'), ('goodnews.ae', 'disavow', null), ('old-spam.xyz', 'disavow', null)"));
    const d = await asUser(viewer, () => q<{ domain: string; manual: boolean }>("select domain, manual from public.disavow_list()"));
    expect(d).toEqual([
      { domain: "best-seo-dubai.net", manual: false }, { domain: "cheap-links.cfd", manual: false }, { domain: "goodnews.ae", manual: true },
      { domain: "old-spam.xyz", manual: true }, { domain: "spammy.com", manual: false },
    ]);
    // the kept domain is still listed as flagged, with the decision, so it stays visible
    const kept = await q<{ decision: string }>("select decision from public.toxic_backlinks() where domain = 'footerlinks.org'");
    expect(kept).toEqual([{ decision: "keep" }]);
  });

  it("leaves spam and link-network domains out of the link gap, and lists them separately", async () => {
    const gap = await asUser(viewer, () => q<{ domain: string }>("select domain from public.link_gap(2, 100)"));
    expect(gap.map((g) => g.domain)).toEqual(["dubai-directory.ae", "trade-mag.com"]);
    const ex = await asUser(viewer, () => q<{ domain: string; reasons: string[] }>("select domain, reasons from public.link_gap_excluded(2, 100)"));
    expect(Object.fromEntries(ex.map((e) => [e.domain, e.reasons]))).toEqual({ "links.shop": ["spam_tld"], "web-network.info": ["pbn_pattern"] });
    // a person can bring one back, or take a normal one out
    await asUser(editor, () => q("insert into public.backlink_domain_reviews (domain, decision) values ('web-network.info', 'keep'), ('trade-mag.com', 'disavow')"));
    expect((await q<{ domain: string }>("select domain from public.link_gap(2, 100)")).map((g) => g.domain)).toEqual(["dubai-directory.ae", "web-network.info"]);
    expect((await q<{ domain: string }>("select domain from public.link_gap_excluded(2, 100)")).map((g) => g.domain)).toEqual(["links.shop", "trade-mag.com"]);
  });

  it("keeps existing backlink records untouched", async () => {
    const [{ n }] = await q<{ n: number }>("select count(*)::int as n from public.referring_domains where lost_on is null");
    expect(n).toBe(6);
  });

  it("lets editors and admins decide; viewers and anonymous users cannot", async () => {
    await expect(asUser(viewer, () => q("insert into public.backlink_domain_reviews (domain, decision) values ('x.com', 'keep')"))).rejects.toThrow(/row-level security/);
    await expect(asUser(editor, () => q("insert into public.backlink_domain_reviews (domain, decision) values ('X.com', 'keep')"))).rejects.toThrow(/check/);
    await expect(as(db, "anon", null, () => q("select * from public.disavow_list()"))).rejects.toThrow(/permission denied/);
    await asUser(admin, () => q("update public.backlink_domain_reviews set decision = 'keep' where domain = 'goodnews.ae'"));
  });
});

describe("citation sources", () => {
  it("adds the starter list, which editors can update but not delete", async () => {
    const rows = await asUser(viewer, () => q<{ name: string; category: string; status: string }>("select name, category, status from public.citation_sources order by name"));
    expect(rows.length).toBeGreaterThanOrEqual(15);
    expect(rows.every((r) => r.status === "todo")).toBe(true);
    expect(new Set(rows.map((r) => r.category))).toEqual(new Set(["map", "directory", "chamber", "marketplace", "social", "partner"]));
    await asUser(editor, () => q("update public.citation_sources set status = 'live', listing_url = 'https://www.yellowpages-uae.com/x' where name = 'Yellow Pages UAE'"));
    await asUser(editor, () => q("insert into public.citation_sources (name, url, category) values ('Daikin service partners', 'https://www.example-ac-brand.ae/partners', 'partner')"));
    await expect(asUser(editor, () => q("insert into public.citation_sources (name, category, built_in) values ('Fake', 'directory', true)"))).rejects.toThrow(/row-level security/);
    await expect(asUser(editor, () => q("insert into public.citation_sources (name, url, category) values ('Bad', 'http://x.com', 'directory')"))).rejects.toThrow(/check/);
    expect(await asUser(admin, () => q("delete from public.citation_sources where name = 'Yellow Pages UAE' returning id"))).toEqual([]);
    expect((await asUser(admin, () => q("delete from public.citation_sources where name = 'Daikin service partners' returning id"))).length).toBe(1);
    await expect(asUser(viewer, () => q("update public.citation_sources set status = 'live' returning id"))).resolves.toEqual([]);
  });
});

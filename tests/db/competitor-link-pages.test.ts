import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const comp: Record<string, string> = {};
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const page = (domain: string, extra: Record<string, unknown> = {}) => ({
  source_domain: domain, source_url: `https://${domain}/best-ac-companies-dubai`, source_title: `Best AC companies (${domain})`,
  target_url: "https://rival.ae/ac", anchor_text: "AC repair", nofollow: false, domain_authority: 40, page_authority: 30, spam_score: 2,
  first_seen: "2026-03-01", last_seen: "2026-11-20", ...extra,
});
const ingest = (competitor: string, rows: unknown[], snapshot: string) =>
  svc(() => q<{ n: number }>("select public.ingest_competitor_link_pages($1, $2::jsonb, $3::date) as n", [comp[competitor], JSON.stringify(rows), snapshot]));

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  for (const r of await q<{ id: string; domain: string }>("insert into public.competitors (domain) values ('a.ae'), ('b.ae'), ('old.ae') returning id, domain")) comp[r.domain] = r.id;
  await q("update public.competitors set active = false where domain = 'old.ae'");
  // we already have a live link from ours.ae, and lost one from lost.ae
  await svc(() => q("select public.ingest_referring_domains($1::jsonb, '2026-11-20', true)", [JSON.stringify([{ domain: "ours.ae", domain_authority: 30 }, { domain: "lost.ae" }])]));
  await svc(() => q("select public.ingest_referring_domains($1::jsonb, '2026-11-27', true)", [JSON.stringify([{ domain: "ours.ae", domain_authority: 30 }])]));
});

describe("competitor link pages", () => {
  it("is written by the job only, one page per competitor and site, and read by signed-in users", async () => {
    const [{ n }] = await ingest("a.ae", [page("dubai-directory.ae"), page("Dubai-Directory.ae", { source_url: "https://dubai-directory.ae/other", page_authority: 10 }),
      page("ours.ae"), page("lost.ae"), page("b.ae"), page("links.shop"), page("trade-mag.com", { nofollow: true, domain_authority: 60 }),
      page("kept-links.shop"), page("disavowed.ae"), { source_domain: "bad.ae", source_url: "javascript:alert(1)" }], "2026-11-29");
    expect(n).toBe(8);
    const rows = await asUser(viewer, () => q<{ source_url: string }>("select source_url from public.competitor_link_pages where source_domain = 'dubai-directory.ae'"));
    // the stronger page wins when Moz sends two for one site
    expect(rows).toEqual([{ source_url: "https://dubai-directory.ae/best-ac-companies-dubai" }]);
    await ingest("b.ae", [page("dubai-directory.ae", { domain_authority: 42 })], "2026-11-29");
    await ingest("old.ae", [page("inactive-only.ae")], "2026-11-29");

    await expect(asUser(editor, () => q("insert into public.competitor_link_pages (competitor_id, source_domain, source_url, fetched_on) values ($1, 'x.ae', 'https://x.ae', '2026-11-29')", [comp["a.ae"]]))).rejects.toThrow();
    await expect(asUser(editor, () => q("select public.ingest_competitor_link_pages($1, '[]'::jsonb, '2026-11-29')", [comp["a.ae"]]))).rejects.toThrow(/permission denied/);
    await expect(as(db, "anon", null, () => q("select public.competitor_link_opportunities()"))).rejects.toThrow(/permission denied/);
    expect(await as(db, "anon", null, () => q("select * from public.competitor_link_pages"))).toEqual([]);
  });

  it("lists pages on sites that link to competitors but not to us, without spam, disavowed or competitor sites", async () => {
    await asUser(editor, () => q("insert into public.backlink_domain_reviews (domain, decision) values ('disavowed.ae', 'disavow'), ('kept-links.shop', 'keep')"));
    await asUser(editor, () => q("insert into public.backlink_opportunities (domain, status, notes) values ('trade-mag.com', 'rejected', 'paid only'), ('lost.ae', 'contacting', null)"));
    const rows = await asUser(viewer, () => q<{ source_domain: string; competitor: string; competitors_on_site: number; status: string; notes: string | null; nofollow: boolean }>(
      "select source_domain, competitor, competitors_on_site, status, notes, nofollow from public.competitor_link_opportunities()"));
    expect(rows).toEqual([
      { source_domain: "dubai-directory.ae", competitor: "a.ae", competitors_on_site: 2, status: "new", notes: null, nofollow: false },
      { source_domain: "dubai-directory.ae", competitor: "b.ae", competitors_on_site: 2, status: "new", notes: null, nofollow: false },
      { source_domain: "kept-links.shop", competitor: "a.ae", competitors_on_site: 1, status: "new", notes: null, nofollow: false },
      // lost links count as not linking to us any more
      { source_domain: "lost.ae", competitor: "a.ae", competitors_on_site: 1, status: "contacting", notes: null, nofollow: false },
      // rejected sites go last
      { source_domain: "trade-mag.com", competitor: "a.ae", competitors_on_site: 1, status: "rejected", notes: "paid only", nofollow: true },
    ]);
    expect((await q<{ n: number }>("select count(*)::int as n from public.competitor_link_opportunities(1)"))[0].n).toBe(1);
  });

  it("counts competitors on a site from their linking-domain lists too", async () => {
    await svc(() => q("select public.ingest_competitor_linking_domains($1, $2::jsonb, '2026-11-29')", [comp["b.ae"], JSON.stringify([{ domain: "kept-links.shop", domain_authority: 20 }])]));
    const [r] = await q<{ competitors_on_site: number }>("select competitors_on_site from public.competitor_link_opportunities() where source_domain = 'kept-links.shop'");
    expect(r.competitors_on_site).toBe(2);
  });

  it("keeps pages from a short run and removes pages not seen for 90 days", async () => {
    await ingest("a.ae", [page("trade-mag.com")], "2027-01-15");
    expect((await q<{ n: number }>("select count(*)::int as n from public.competitor_link_pages where competitor_id = $1", [comp["a.ae"]]))[0].n).toBe(8);
    await ingest("a.ae", [page("trade-mag.com")], "2027-03-01");
    expect(await q("select source_domain, fetched_on::text from public.competitor_link_pages where competitor_id = $1", [comp["a.ae"]]))
      .toEqual([{ source_domain: "trade-mag.com", fetched_on: "2027-03-01" }]);
    // other competitors' pages are untouched
    expect((await q<{ n: number }>("select count(*)::int as n from public.competitor_link_pages where competitor_id = $1", [comp["b.ae"]]))[0].n).toBe(1);
  });

  it("removes a competitor's pages with the competitor", async () => {
    await q("delete from public.competitors where domain = 'old.ae'");
    expect(await q("select 1 from public.competitor_link_pages where source_domain = 'inactive-only.ae'")).toEqual([]);
  });
});

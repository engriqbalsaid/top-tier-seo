import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const SITE = "https://www.toptiertechservices.com";
const ids: Record<string, string> = {};

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const json = (v: unknown) => JSON.stringify(v);
const audit = (id: string, a: Record<string, unknown>, issues: unknown[] = [], links: unknown[] | null = [], content: unknown = null) =>
  svc(() => q<{ r: { opened: number; resolved: number } }>("select public.record_page_audit($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb) as r",
    [id, json(a), json(issues), links === null ? null : json(links), content === null ? null : json(content)]));

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  const pages = [
    { path: "/", type: "home", locale: "en", alt: "/ar" }, { path: "/ar", type: "home", locale: "ar", alt: "/" },
    { path: "/services/ac-maintenance-dubai", type: "service", locale: "en", alt: null },
    { path: "/services/plumbing-dubai", type: "service", locale: "en", alt: null },
    { path: "/blog/ac-tips", type: "blog", locale: "en", alt: null },
  ];
  await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json(pages.map((p) => ({
    url: SITE + encodeURI(p.path), path: p.path, locale: p.locale, page_type: p.type, alternate_url: p.alt ? SITE + p.alt : null })))]));
  for (const r of await q<{ id: string; path: string }>("select id, path from public.seo_pages")) ids[r.path] = r.id;
});

describe("page audits", () => {
  it("records the crawl, copies latest values onto the page, stores content and links", async () => {
    const [{ r }] = await audit(ids["/services/ac-maintenance-dubai"],
      { http_status: 200, indexable: true, title: "AC Maintenance Dubai | Top Tier", meta_description: "Short", h1: ["AC Maintenance in Dubai"], word_count: 820,
        hreflang: { "en-AE": `${SITE}/services/ac-maintenance-dubai` }, schema_types: ["Service"] },
      [{ code: "meta_too_short", severity: "warning" }, { code: "hreflang_missing", severity: "warning" }],
      [{ target_url: `${SITE}/services/plumbing-dubai`, anchor_text: "plumbing services" }, { target_url: `${SITE}/contact`, anchor_text: "contact" }],
      { text: "We service split and ducted AC units across Dubai. Regular ac maintenance saves energy.", headings: [{ level: 2, text: "Why" }] });
    expect(r).toEqual({ opened: 2, resolved: 0 });
    const [p] = await q<{ title: string; h1: string; word_count: number; http_status: number; last_audited_at: string }>(
      "select title, h1, word_count, http_status, last_audited_at from public.seo_pages where id = $1", [ids["/services/ac-maintenance-dubai"]]);
    expect(p).toMatchObject({ title: "AC Maintenance Dubai | Top Tier", h1: "AC Maintenance in Dubai", word_count: 820, http_status: 200 });
    const links = await q<{ target_url: string; linked: boolean }>("select target_url, target_page_id is not null as linked from public.page_links order by target_url");
    expect(links).toEqual([{ target_url: `${SITE}/contact`, linked: false }, { target_url: `${SITE}/services/plumbing-dubai`, linked: true }]);
  });

  it("keeps an issue open while it persists and resolves it once fixed", async () => {
    const id = ids["/services/ac-maintenance-dubai"];
    const [{ r }] = await audit(id, { http_status: 200 }, [{ code: "hreflang_missing", severity: "warning" }], null);
    expect(r).toEqual({ opened: 0, resolved: 1 }); // meta_too_short fixed
    const open = await q<{ issue_code: string }>("select issue_code from public.audit_issues where resolved_at is null");
    expect(open.map((o) => o.issue_code)).toEqual(["hreflang_missing"]);
    // links were not re-sent (null): the existing graph is kept
    expect((await q("select * from public.page_links")).length).toBe(2);
    // the issue comes back later: a new open row, the old one stays resolved (history)
    await audit(id, { http_status: 200 }, [{ code: "meta_too_short", severity: "warning" }, { code: "hreflang_missing", severity: "warning" }], null);
    expect((await q("select * from public.audit_issues where issue_code = 'meta_too_short'")).length).toBe(2);
  });

  it("summarises the audit, duplicates, orphans and broken links", async () => {
    await audit(ids["/services/plumbing-dubai"], { http_status: 404, title: "AC Maintenance Dubai | Top Tier" }, [{ code: "http_error", severity: "critical" }],
      [{ target_url: `${SITE}/services/ac-maintenance-dubai`, anchor_text: "ac maintenance" }]);
    await audit(ids["/"], { http_status: 200, title: "Top Tier", hreflang: { "ar-AE": `${SITE}/ar` } }, [],
      [{ target_url: `${SITE}/services/ac-maintenance-dubai`, anchor_text: "AC" }]);
    await audit(ids["/ar"], { http_status: 200, title: "توب تير", hreflang: { "en-AE": `${SITE}/blog/ac-tips` } }, []);
    await audit(ids["/blog/ac-tips"], { http_status: 200, title: "AC tips" }, []);
    const [{ o }] = await asUser(viewer, () => q<{ o: Record<string, number> }>("select public.technical_overview() as o"));
    expect(o).toMatchObject({ pages: 5, audited: 5, critical: 1, duplicate_titles: 1, broken_links: 1 });
    const [{ s }] = await asUser(viewer, () => q<{ s: Record<string, { path?: string; paths?: string[]; page?: string; points_to?: string; target?: string }[]> }>("select public.site_issues() as s"));
    expect(s.duplicate_titles[0].paths).toEqual(["/services/ac-maintenance-dubai", "/services/plumbing-dubai"]);
    expect(s.broken_links.map((b) => b.target)).toEqual(["/services/plumbing-dubai"]);
    // nobody links to the blog post; home pages ("/" and "/ar") are never reported as orphans
    expect(s.orphans.map((x) => x.path)).toEqual(["/blog/ac-tips"]);
    // "/" says its Arabic page is /ar, but /ar points to the blog post instead
    expect(s.hreflang_not_returned).toContainEqual({ page: "/", points_to: "/ar" });
  });
});

describe("content scores", () => {
  it("scores pages against the queries they receive and flags missing words", async () => {
    const id = ids["/services/ac-maintenance-dubai"];
    await svc(() => q("select public.ingest_gsc('query_page', $1::jsonb)", [json([
      { url: `${SITE}/services/ac-maintenance-dubai`, path: "/services/ac-maintenance-dubai", locale: "en", page_type: "service", date: "2026-11-10", query: "ac maintenance dubai", query_locale: "en", clicks: 3, impressions: 400, position: 6 },
      { url: `${SITE}/services/ac-maintenance-dubai`, path: "/services/ac-maintenance-dubai", locale: "en", page_type: "service", date: "2026-11-10", query: "duct cleaning price", query_locale: "en", clicks: 0, impressions: 60, position: 12 },
    ])]));
    const rows = await asUser(viewer, () => q<{ page_id: string; score: number; top_query: string; failed: string[]; striking_missing: number }>(
      "select * from public.content_scores('2026-11-01', '2026-11-30')"));
    const ac = rows.find((r) => r.page_id === id)!;
    expect(ac.top_query).toBe("ac maintenance dubai");
    expect(ac.striking_missing).toBe(1); // "duct cleaning price" words are not on the page
    expect(ac.failed).toEqual(expect.arrayContaining(["striking_queries_missing", "no_faq_schema", "no_language_pair", "low_ctr"]));
    expect(ac.failed).not.toContain("focus_not_in_title");
    expect(ac.score).toBeLessThan(100);
    const qs = await asUser(viewer, () => q<{ query: string; in_title: boolean; in_text: boolean }>(
      "select query, in_title, in_text from public.content_page_queries($1, '2026-11-01', '2026-11-30')", [id]));
    expect(qs).toEqual([{ query: "ac maintenance dubai", in_title: true, in_text: true }, { query: "duct cleaning price", in_title: false, in_text: false }]);
  });

  it("scores one page on its own exactly as in the full list", async () => {
    const all = await asUser(viewer, () => q<{ page_id: string }>("select * from public.content_scores('2026-11-01', '2026-11-30')"));
    expect(all.length).toBeGreaterThan(1);
    for (const row of all) {
      const one = await asUser(viewer, () => q("select * from public.content_scores('2026-11-01', '2026-11-30', $1)", [row.page_id]));
      expect(one).toEqual([row]);
    }
    expect(await asUser(viewer, () => q("select * from public.content_scores('2026-11-01', '2026-11-30', gen_random_uuid())"))).toEqual([]);
    // signed-out visitors still cannot run it
    const id = ids["/services/ac-maintenance-dubai"];
    await as(db, "anon", null, async () => {
      await expect(db.query("select * from public.content_scores('2026-11-01', '2026-11-30', $1)", [id])).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.seo_terms_present('a', 'a')")).rejects.toThrow(/permission denied/);
    });
  });
});

describe("internal link suggestions and PageSpeed", () => {
  it("replaces new suggestions but keeps people's decisions, which editors (not viewers) make", async () => {
    const s = (src: string, tgt: string, anchor: string) => ({ source_page_id: ids[src], target_page_id: ids[tgt], anchor_text: anchor, context: "…", score: 5 });
    await svc(() => q("select public.replace_link_suggestions($1::jsonb)", [json([s("/blog/ac-tips", "/services/ac-maintenance-dubai", "ac maintenance"), s("/", "/blog/ac-tips", "ac tips"), s("/", "/", "self")])]));
    expect((await q("select * from public.internal_link_suggestions")).length).toBe(2); // self-link ignored
    await asUser(viewer, async () => expect((await db.query("update public.internal_link_suggestions set status = 'planned'")).affectedRows).toBe(0));
    await asUser(editor, () => q("update public.internal_link_suggestions set status = 'dismissed' where anchor_text = 'ac tips'"));
    await svc(() => q("select public.replace_link_suggestions($1::jsonb)", [json([s("/blog/ac-tips", "/services/ac-maintenance-dubai", "ac maintenance"), s("/", "/blog/ac-tips", "ac tips")])]));
    const rows = await q<{ anchor_text: string; status: string }>("select anchor_text, status from public.internal_link_suggestions order by anchor_text");
    expect(rows).toEqual([{ anchor_text: "ac maintenance", status: "new" }, { anchor_text: "ac tips", status: "dismissed" }]);
    const [{ o }] = await asUser(viewer, () => q<{ o: { suggestions_new: number; weak: { path: string; inbound: number }[] } }>("select public.internal_link_overview() as o"));
    expect(o.suggestions_new).toBe(1);
    expect(o.weak.find((w) => w.path === "/services/ac-maintenance-dubai")?.inbound).toBe(2);
  });

  it("records PageSpeed results on the page", async () => {
    await svc(() => q("select public.record_pagespeed($1, $2::jsonb)", [ids["/"], json({ performance_score: 91, lcp_ms: 2100.4, cls: 0.02, inp_ms: 120, source: "field" })]));
    const [p] = await q<{ performance_score: string; lcp_ms: number; cwv_source: string }>("select performance_score, lcp_ms, cwv_source from public.seo_pages where id = $1", [ids["/"]]);
    expect([Number(p.performance_score), p.lcp_ms, p.cwv_source]).toEqual([91, 2100, "field"]);
  });

  it("keeps the audit writers away from signed-in users", async () => {
    await asUser(editor, async () => {
      await expect(db.query("select public.record_page_audit($1, '{}', '[]', '[]', '{}')", [ids["/"]])).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.replace_link_suggestions('[]')")).rejects.toThrow(/permission denied/);
      await expect(db.query("insert into public.audit_issues (page_id, issue_code, severity) values ($1, 'x', 'info')", [ids["/"]])).rejects.toThrow(/row-level security/);
    });
    await as(db, "anon", null, async () => expect((await q("select * from public.page_content")).length).toBe(0));
  });
});

describe("links to pages added to the sitemap later", () => {
  it("are matched when the page joins the sitemap, without re-crawling the linking page", async () => {
    const linked = async () => (await q<{ linked: boolean }>("select target_page_id is not null as linked from public.page_links where target_url = $1", [`${SITE}/contact`]))
      .map((r) => r.linked);
    expect(await linked()).toEqual([false]);   // /contact was not in the sitemap when the AC page was crawled
    const pages = (await q<{ url: string; path: string; locale: string; page_type: string }>("select url, path, locale, page_type from public.seo_pages where removed_at is null"))
      .map((p) => ({ ...p, alternate_url: null }));
    await svc(() => q("select public.ingest_sitemap($1::jsonb)", [json([...pages, { url: `${SITE}/contact`, path: "/contact", locale: "en", page_type: "static", alternate_url: null }])]));
    expect(await linked()).toEqual([true]);
    const [{ id }] = await q<{ id: string }>("select id from public.seo_pages where path = '/contact'");
    const [{ target }] = await q<{ target: string }>("select target_page_id as target from public.page_links where target_url = $1", [`${SITE}/contact`]);
    expect(target).toBe(id);
  });

  it("cannot be run directly by signed-in users", async () => {
    await expect(asUser(editor, () => q("select public.claim_page_links()"))).rejects.toThrow();
  });
});

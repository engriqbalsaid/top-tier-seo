import { describe, expect, it } from "vitest";
import { createSiteServiceClient, scopedChildWrite } from "@/lib/site-scope";

const SITE = "00000000-0000-0000-0000-000000000002";
const OTHER_PAGE = "a0000000-0000-0000-0000-000000000009";

interface Sent { method: string; path: string; params: URLSearchParams; headers: Headers; body: unknown }

/** A client whose requests are recorded; `reply` answers each one (default: an empty list). */
function client(reply: (r: Sent) => unknown = () => []) {
  const sent: Sent[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const r: Sent = { method: init?.method ?? "GET", path: url.pathname, params: url.searchParams, headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined };
    sent.push(r);
    return new Response(JSON.stringify(reply(r)), { status: 200, headers: { "content-type": "application/json" } });
  };
  const db = createSiteServiceClient("https://db.example.test", "service-key", SITE, { global: { fetch: fetchImpl as typeof fetch } });
  return { db, sent };
}

describe("site-scoped service client", () => {
  it("sends the site header with every request, including function calls", async () => {
    const { db, sent } = client(() => ({}));
    await db.rpc("dashboard_overview");
    expect(sent[0].path).toBe("/rest/v1/rpc/dashboard_overview");
    expect(sent[0].headers.get("x-company-id")).toBe(SITE);
    expect(db.siteId).toBe(SITE);
  });

  it("filters reads, updates and deletes of site tables by the site", async () => {
    const { db, sent } = client();
    await db.from("seo_keywords").select("id, keyword").eq("tracked", true);
    await db.from("seo_keywords").select("*", { count: "exact", head: true });
    await db.from("competitors").update({ active: false, company_id: "00000000-0000-0000-0000-000000000001" }).eq("id", "x");
    await db.from("competitors").delete().eq("id", "x");
    for (const r of sent) expect(r.params.get("company_id"), `${r.method} ${r.path}`).toBe(`eq.${SITE}`);
    expect(sent[0].params.get("tracked")).toBe("eq.true");
    expect(sent[1].method).toBe("HEAD");
    // an update can never move a row to another site
    expect(sent[2].body).toEqual({ active: false });
  });

  it("puts new rows of site tables in the site, whatever the caller passes", async () => {
    const { db, sent } = client();
    await db.from("seo_keywords").insert({ keyword: "blocked drain", company_id: "00000000-0000-0000-0000-000000000001" });
    await db.from("gsc_queries").upsert([{ query: "a" }, { query: "b" }], { onConflict: "company_id,query" });
    expect(sent[0].body).toEqual({ keyword: "blocked drain", company_id: SITE });
    expect(sent[1].body).toEqual([{ query: "a", company_id: SITE }, { query: "b", company_id: SITE }]);
  });

  it("reads child tables through their parent row", async () => {
    const { db, sent } = client();
    await db.from("page_content").select("page_id, text").in("page_id", ["p"]);
    await db.from("serp_results").select();
    await db.from("page_links").select("source_page_id", { count: "exact", head: true }).eq("target_page_id", "p");
    expect(sent[0].params.get("select")).toBe("page_id,text,site_scope:seo_pages!page_id!inner()");
    expect(sent[0].params.get("site_scope.company_id")).toBe(`eq.${SITE}`);
    expect(sent[1].params.get("select")).toBe("*,site_scope:seo_keywords!keyword_id!inner()");
    expect(sent[2].params.get("select")).toBe("source_page_id,site_scope:seo_pages!source_page_id!inner()");
  });

  it("does not insert child rows whose parent belongs to another site", async () => {
    const { db, sent } = client((r) => (r.path === "/rest/v1/seo_pages" ? [] : [{ id: "draft" }]));
    const res = await db.from("content_drafts").insert({ page_id: OTHER_PAGE, en: {}, ar: {} }).select("id").single();
    expect(res.error?.message).toMatch(/not part of this site/);
    expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /rest/v1/seo_pages"]);
    expect(sent[0].params.get("company_id")).toBe(`eq.${SITE}`);
    expect(sent[0].params.get("id")).toBe(`in.(${OTHER_PAGE})`);
  });

  it("inserts child rows whose parent is in the site", async () => {
    const { db, sent } = client((r) => (r.path === "/rest/v1/seo_pages" ? [{ id: OTHER_PAGE }] : { id: "draft" }));
    const res = await db.from("content_drafts").insert({ page_id: OTHER_PAGE, en: {}, ar: {} }).select("id").single();
    expect(res.error).toBeNull();
    expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /rest/v1/seo_pages", "POST /rest/v1/content_drafts"]);
  });

  it("refuses direct updates and deletes of child rows, and allows them through scopedChildWrite", async () => {
    const { db, sent } = client((r) => (r.path === "/rest/v1/seo_pages" ? (r.params.get("id") === `eq.${OTHER_PAGE}` ? [] : { id: "p1" }) : []));
    expect(() => db.from("content_drafts").update({ status: "ready" })).toThrow(/scopedChildWrite/);
    expect(() => db.from("audit_issues").delete()).toThrow(/scopedChildWrite/);

    const refused = await scopedChildWrite(db, "content_drafts", OTHER_PAGE, (t) => t.update({ status: "ready" }).eq("page_id", OTHER_PAGE));
    expect((refused as { error: { message: string } }).error.message).toMatch(/not part of this site/);
    expect(sent.filter((r) => r.method === "PATCH")).toEqual([]);

    await scopedChildWrite(db, "content_drafts", "p1", (t) => t.update({ status: "ready" }).eq("page_id", "p1").eq("id", "d1"));
    const patch = sent.find((r) => r.method === "PATCH")!;
    expect(patch.path).toBe("/rest/v1/content_drafts");
    expect(patch.params.get("page_id")).toBe("eq.p1");
  });

  it("leaves shared tables alone", async () => {
    const { db, sent } = client();
    await db.from("profiles").select("id, role");
    await db.from("companies").select("id, name");
    expect(sent.map((r) => r.params.get("company_id"))).toEqual([null, null]);
  });
});

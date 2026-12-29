import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string;
const TOP = "00000000-0000-0000-0000-000000000001", RAPID = "00000000-0000-0000-0000-000000000002";
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const onSite = async <T>(site: string, fn: () => Promise<T>) => {
  await db.query("select set_config('app.company_id', $1, false)", [site]);
  try { return await fn(); } finally { await db.query("select set_config('app.company_id', '', false)"); }
};
const record = (rows: unknown[]) => svc(async () => (await q<{ r: { added: number; updated: number } }>(
  "select public.record_brand_mentions($1::jsonb) as r", [JSON.stringify(rows)]))[0].r);
const row = (company_id: string, url: string, extra: Record<string, unknown> = {}) => ({
  company_id, url, domain: new URL(url).hostname.replace(/^www\./, ""), title: "Best handymen in Dubai", snippet: "…we hired Top Tier Technical Services…",
  language: "en", domain_rating: 40, page_category: ["/Home"], published_at: "2027-01-02T10:00:00Z", matched_at: "2027-01-03T11:00:00Z",
  links_to_site: false, ...extra,
});

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
});

describe("brand mentions (SQL 21)", () => {
  it("saves each page once per website, keeps a person's decision when the page is seen again, and skips unknown websites", async () => {
    expect(await record([row(TOP, "https://news.ae/a"), row(RAPID, "https://news.ae/a"), row(TOP, "https://blog.ae/b", { links_to_site: null }),
      row("00000000-0000-0000-0000-000000000099", "https://x.ae/c"), row(TOP, "ftp://bad.ae/d")])).toEqual({ added: 3, updated: 0 });

    await q("update public.brand_mentions set status = 'ignored' where url = 'https://news.ae/a' and company_id = $1", [TOP]);
    expect(await record([row(TOP, "https://news.ae/a", { links_to_site: true, title: null, matched_at: "2027-01-05T09:00:00Z" })]))
      .toEqual({ added: 0, updated: 1 });
    const [a] = await q<{ status: string; links_to_site: boolean; title: string; matched_at: Date }>(
      "select status, links_to_site, title, matched_at from public.brand_mentions where url = 'https://news.ae/a' and company_id = $1", [TOP]);
    expect(a).toMatchObject({ status: "ignored", links_to_site: true, title: "Best handymen in Dubai" });
    expect(new Date(a.matched_at).toISOString()).toBe("2027-01-05T09:00:00.000Z");
  });

  it("shows each website only its own mentions; editors can mark them, viewers cannot, and nobody can add them", async () => {
    const urls = (site: string, id: string) => onSite(site, () => asUser(id, async () =>
      (await q<{ url: string }>("select url from public.brand_mentions order by url")).map((r) => r.url)));
    expect(await urls(TOP, viewer)).toEqual(["https://blog.ae/b", "https://news.ae/a"]);
    expect(await urls(RAPID, viewer)).toEqual(["https://news.ae/a"]);

    const mark = (id: string) => onSite(TOP, () => asUser(id, async () =>
      (await db.query("update public.brand_mentions set status = 'opportunity' where url = 'https://blog.ae/b'")).affectedRows));
    expect(await mark(viewer)).toBe(0);
    expect(await mark(editor)).toBe(1);
    expect(await onSite(RAPID, () => asUser(editor, async () =>
      (await db.query("update public.brand_mentions set status = 'ignored' where company_id = $1", [TOP])).affectedRows))).toBe(0);

    await expect(onSite(TOP, () => asUser(editor, () => q("insert into public.brand_mentions (url, domain) values ('https://e.ae/x', 'e.ae')"))))
      .rejects.toThrow(/row-level security/);
    await expect(onSite(TOP, () => asUser(editor, () => q("select public.record_brand_mentions('[]'::jsonb)")))).rejects.toThrow(/permission denied/);
    await expect(q("update public.brand_mentions set status = 'sent'")).rejects.toThrow(/check constraint/);
  });

  it("schedules one daily job for all websites, switched off until an admin turns it on", async () => {
    expect(await q("select company_id, module, schedule, enabled from public.scheduled_tasks where task_key = 'brand_mentions' order by company_id"))
      .toEqual([{ company_id: TOP, module: "mentions", schedule: "50 4 * * *", enabled: false },
        { company_id: RAPID, module: "mentions", schedule: "50 4 * * *", enabled: false },
        { company_id: "00000000-0000-0000-0000-000000000003", module: "mentions", schedule: "50 4 * * *", enabled: false }]);
    await svc(() => q("select public.record_api_usage('firehose', 'stream', 3, 0, 0)"));
    expect(await q("select provider, requests from public.api_usage where provider = 'firehose'")).toEqual([{ provider: "firehose", requests: 3 }]);
  });
});

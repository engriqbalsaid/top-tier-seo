import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, editor: string, viewer: string, convEditor: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
});

describe("AI conversations", () => {
  it("are private to their owner, readable by admins for audit", async () => {
    [{ id: convEditor }] = await asUser(editor, () => q<{ id: string }>("insert into public.ai_conversations (user_id, title) values ($1, 'AC pages') returning id", [editor]));
    await svc(() => q("insert into public.ai_messages (conversation_id, role, content, text) values ($1, 'user', '[]', 'hello')", [convEditor]));
    expect((await asUser(viewer, () => q("select * from public.ai_conversations"))).length).toBe(0);
    expect((await asUser(viewer, () => q("select * from public.ai_messages"))).length).toBe(0);
    expect((await asUser(admin, () => q("select * from public.ai_messages"))).length).toBe(1);
    expect((await asUser(editor, () => q("select * from public.ai_messages"))).length).toBe(1);
  });

  it("cannot be created for someone else, and messages cannot be written or edited by users", async () => {
    await asUser(viewer, () => expect(db.query("insert into public.ai_conversations (user_id) values ($1)", [editor])).rejects.toThrow(/row-level security/));
    await asUser(editor, async () => {
      await expect(db.query("insert into public.ai_messages (conversation_id, role, content) values ($1, 'assistant', '[]')", [convEditor])).rejects.toThrow(/row-level security/);
      expect((await db.query("update public.ai_messages set text = 'forged'")).affectedRows).toBe(0);
      expect((await db.query("delete from public.ai_messages")).affectedRows).toBe(0);
    });
  });
});

describe("recommendations, drafts and reports", () => {
  it("de-duplicates recommendations and lets editors (not viewers) change their status", async () => {
    await svc(() => q("insert into public.seo_recommendations (source, title, dedupe_key) values ('ai', 'Add FAQ schema to AC page', 'faq:ac')"));
    await svc(() => expect(db.query("insert into public.seo_recommendations (source, title, dedupe_key) values ('ai', 'Same again', 'faq:ac')")).rejects.toThrow(/seo_recommendations_dedupe/));
    await asUser(viewer, async () => expect((await db.query("update public.seo_recommendations set status = 'done'")).affectedRows).toBe(0));
    await asUser(editor, async () => expect((await db.query("update public.seo_recommendations set status = 'accepted'")).affectedRows).toBe(1));
    // people may add their own recommendations, but cannot pose as the AI
    await asUser(editor, () => expect(db.query("insert into public.seo_recommendations (source, title, dedupe_key) values ('ai', 'Fake AI', 'x')")).rejects.toThrow(/row-level security/));
    await asUser(editor, () => q("insert into public.seo_recommendations (source, title, dedupe_key) values ('user', 'My idea', 'user:1')"));
  });

  it("keeps drafts and reports server-written, with editor-only draft status changes", async () => {
    await svc(() => q("insert into public.seo_pages (url, path, locale) values ('https://www.toptiertechservices.com/', '/', 'en')"));
    const [{ id: pageId }] = await q<{ id: string }>("select id from public.seo_pages limit 1");
    await svc(() => q("insert into public.content_drafts (page_id, en, ar) values ($1, '{\"title\":\"x\"}', '{\"title\":\"س\"}')", [pageId]));
    await asUser(editor, () => expect(db.query("insert into public.content_drafts (page_id, en, ar) values ($1, '{}', '{}')", [pageId])).rejects.toThrow(/row-level security/));
    await asUser(viewer, async () => expect((await db.query("update public.content_drafts set status = 'ready'")).affectedRows).toBe(0));
    await asUser(editor, async () => expect((await db.query("update public.content_drafts set status = 'ready'")).affectedRows).toBe(1));
    await svc(() => q("insert into public.seo_reports (period_type, period_start, period_end) values ('daily', '2026-11-28', '2026-11-28')"));
    await svc(() => expect(db.query("insert into public.seo_reports (period_type, period_start, period_end) values ('daily', '2026-11-28', '2026-11-28')")).rejects.toThrow(/seo_reports_unique/));
    expect((await asUser(viewer, () => q("select * from public.seo_reports"))).length).toBe(1);
    await as(db, "anon", null, async () => expect((await q("select * from public.seo_reports")).length).toBe(0));
  });

  it("summarises AI spend by feature", async () => {
    await svc(() => q("select public.record_api_usage('anthropic', 'assistant', 2, 5000, 0.12)"));
    await svc(() => q("select public.record_api_usage('anthropic', 'report', 1, 3000, 0.05)"));
    const rows = await asUser(viewer, () => q<{ feature: string; cost_usd: string }>("select * from public.ai_usage_by_feature(30)"));
    expect(rows.map((r) => [r.feature, Number(r.cost_usd)])).toEqual([["assistant", 0.12], ["report", 0.05]]);
  });
});

import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

const AUTOMATION = "00000000-0000-0000-0000-000000000a11";
let db: PGlite;
let admin: string, editor: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const CHANGES = JSON.stringify([{ path: "/services/x", locale: "en" }]);
const mode = (m: string) => q("update public.seo_settings set automation_mode = $1", [m]);
const step = (id: string, status: string) => svc(() => q("update public.change_requests set status = $2 where id = $1", [id, status]));
const autoCr = async () => (await svc(() => q<{ id: string }>(
  "insert into public.change_requests (kind, title, changes, created_by, source) values ('meta', 'Auto: title', $1, $2, 'ai') returning id", [CHANGES, AUTOMATION])))[0].id;

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
});

describe("automation", () => {
  it("is off by default, with 5 pages a night below a score of 85", async () => {
    expect(await q("select automation_mode, automation_daily_pages, automation_score_threshold from public.seo_settings where company_id = public.default_company_id()"))
      .toEqual([{ automation_mode: "off", automation_daily_pages: 5, automation_score_threshold: 85 }]);
    expect(await q("select enabled, module from public.scheduled_tasks where company_id = public.default_company_id() and task_key = 'auto_optimize'")).toEqual([{ enabled: false, module: "automation" }]);
  });

  it("allows 1 to 50 pages a night", async () => {
    await q("update public.seo_settings set automation_daily_pages = 50");
    expect((await q<{ automation_daily_pages: number }>("select automation_daily_pages from public.seo_settings"))[0].automation_daily_pages).toBe(50);
    await expect(q("update public.seo_settings set automation_daily_pages = 51")).rejects.toThrow(/automation_daily_pages_check/);
    await expect(q("update public.seo_settings set automation_daily_pages = 0")).rejects.toThrow(/automation_daily_pages_check/);
    await q("update public.seo_settings set automation_daily_pages = 5");
  });

  it("works through SEO opportunities by default", async () => {
    expect(await q("select automation_opportunities from public.seo_settings where company_id = public.default_company_id()")).toEqual([{ automation_opportunities: true }]);
  });

  it("only editors' settings rules apply: an editor cannot switch it on", async () => {
    await as(db, "authenticated", editor, () => q("update public.seo_settings set automation_mode = 'auto'"));
    expect((await q<{ automation_mode: string }>("select automation_mode from public.seo_settings"))[0].automation_mode).toBe("off");
  });

  it("does nothing while off, waits for an admin in draft mode, approves itself only in auto mode", async () => {
    await mode("off");
    const a = await autoCr();
    await expect(step(a, "pending_approval")).rejects.toThrow(/not allowed/);

    await mode("draft");
    await step(a, "pending_approval");
    await expect(step(a, "approved")).rejects.toThrow(/not allowed/);
    await as(db, "authenticated", admin, () => q("update public.change_requests set status = 'approved' where id = $1", [a]));   // a person approves
    expect((await q<{ status: string }>("select status from public.change_requests where id = $1", [a]))[0].status).toBe("approved");

    await mode("auto");
    const b = await autoCr();
    await step(b, "pending_approval");
    await step(b, "approved");
    const [row] = await q<{ status: string; approved_by: string | null }>("select status, approved_by from public.change_requests where id = $1", [b]);
    expect(row).toEqual({ status: "approved", approved_by: null });
    const events = await q<{ to_status: string; actor_type: string }>("select to_status, actor_type from public.approval_events where change_request_id = $1 order by created_at", [b]);
    expect(events.map((e) => `${e.to_status}:${e.actor_type}`)).toEqual(["draft:system", "pending_approval:system", "approved:system"]);
  });

  it("never approves a change a person wrote, even in auto mode", async () => {
    await mode("auto");
    const [{ id }] = await as(db, "authenticated", editor, () => q<{ id: string }>("insert into public.change_requests (title, changes, created_by) values ('Mine', $1, $2) returning id", [CHANGES, editor]));
    await as(db, "authenticated", editor, () => q("update public.change_requests set status = 'pending_approval' where id = $1", [id]));
    await expect(step(id, "approved")).rejects.toThrow(/not allowed/);
  });
});

import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, admin2: string, editor: string, viewer: string, pageId: string, page2: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const CHANGES = JSON.stringify([{ path: "/services/x", locale: "en", proposed: { title: "New title for X", description: "d" } }]);

const create = (user: string, page: string | null = pageId) => asUser(user, () =>
  q<{ id: string; status: string }>("insert into public.change_requests (title, page_id, changes) values ('Better title', $1, $2) returning id, status", [page, CHANGES]));
const setStatus = (user: string | null, id: string, status: string, note: string | null = null) =>
  (user ? (fn: () => Promise<unknown>) => asUser(user, fn) : svc)(() => q("update public.change_requests set status = $2, status_note = $3 where id = $1", [id, status, note]));
const statusOf = async (id: string) => (await q<{ status: string }>("select status from public.change_requests where id = $1", [id]))[0].status;

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  admin2 = await createUser(db, "admin2@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'admin' where id = $1", [admin2]);
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  [{ id: pageId }, { id: page2 }] = await q<{ id: string }>(
    "insert into public.seo_pages (url, path, locale, page_type) values ('https://www.toptiertechservices.com/services/x', '/services/x', 'en', 'service'), ('https://www.toptiertechservices.com/services/y', '/services/y', 'en', 'service') returning id");
});

describe("change requests", () => {
  it("are created as drafts by editors only", async () => {
    await asUser(viewer, () => expect(q("insert into public.change_requests (title, changes) values ('x', $1)", [CHANGES])).rejects.toThrow(/row-level security/));
    await asUser(editor, () => expect(q("insert into public.change_requests (title, changes, status) values ('x', $1, 'approved')", [CHANGES])).rejects.toThrow(/starts as a draft/));
    const [cr] = await create(editor);
    expect(cr.status).toBe("draft");
    // one open change request per page
    await expect(create(editor)).rejects.toThrow(/change_requests_one_open_per_page/);
    await setStatus(editor, cr.id, "closed");
  });

  it("follow the approval workflow, with every step logged", async () => {
    const [cr] = await create(editor);
    await expect(setStatus(editor, cr.id, "approved")).rejects.toThrow(/not allowed: draft → approved/);
    await setStatus(editor, cr.id, "pending_approval", "Please review");
    await expect(setStatus(editor, cr.id, "approved")).rejects.toThrow(/not allowed/);       // editors cannot approve
    await expect(setStatus(viewer, cr.id, "approved")).resolves.toBeDefined();               // viewers: RLS hides the row, nothing changes
    expect(await statusOf(cr.id)).toBe("pending_approval");
    // a draft cannot be edited once submitted
    await asUser(editor, () => expect(q("update public.change_requests set title = 'Other' where id = $1", [cr.id])).rejects.toThrow(/only a draft/));
    // people cannot fake publishing steps
    await expect(setStatus(admin, cr.id, "pr_opened")).rejects.toThrow(/not allowed/);
    await asUser(admin, () => expect(q("update public.change_requests set pr_url = 'https://evil' where id = $1", [cr.id])).rejects.toThrow(/server only/));

    await setStatus(admin, cr.id, "approved", "Looks good");
    const [row] = await q<{ approved_by: string }>("select approved_by from public.change_requests where id = $1", [cr.id]);
    expect(row.approved_by).toBe(admin);
    await svc(() => q("update public.change_requests set status = 'pr_opened', pr_number = 12, pr_url = 'https://github.com/engriqbalsaid/top-tier/pull/12' where id = $1", [cr.id]));
    await setStatus(null, cr.id, "merged");
    await setStatus(null, cr.id, "verified");
    await expect(setStatus(null, cr.id, "draft")).rejects.toThrow(/not allowed: verified → draft/);

    const events = await asUser(viewer, () => q<{ from_status: string | null; to_status: string; actor_type: string; actor_id: string | null; note: string | null }>(
      "select from_status, to_status, actor_type, actor_id, note from public.approval_events where change_request_id = $1 order by created_at, array_position(array['draft', 'pending_approval', 'approved', 'pr_opened', 'merged', 'verified'], to_status)", [cr.id]));
    expect(events.map((e) => [e.from_status, e.to_status, e.actor_type])).toEqual([
      [null, "draft", "user"], ["draft", "pending_approval", "user"], ["pending_approval", "approved", "user"],
      ["approved", "pr_opened", "system"], ["pr_opened", "merged", "system"], ["merged", "verified", "system"]]);
    expect(events[2]).toMatchObject({ actor_id: admin, note: "Looks good" });
  });

  it("need another admin to approve an admin's own request", async () => {
    const [cr] = await create(admin, page2);
    await setStatus(admin, cr.id, "pending_approval");
    await expect(setStatus(admin, cr.id, "approved")).rejects.toThrow(/another admin/);
    await setStatus(admin2, cr.id, "rejected", "Too long");
    await setStatus(admin, cr.id, "draft");
    expect(await statusOf(cr.id)).toBe("draft");
  });

  it("keep an append-only, user-unwritable event log and are never deleted", async () => {
    const [cr] = await q<{ id: string }>("select id from public.change_requests limit 1");
    await asUser(admin, () => expect(q("insert into public.approval_events (change_request_id, to_status, actor_type) values ($1, 'approved', 'user')", [cr.id])).rejects.toThrow());
    await expect(svc(() => q("update public.approval_events set note = 'x'"))).rejects.toThrow(/cannot be changed/);
    await expect(svc(() => q("delete from public.approval_events"))).rejects.toThrow(/cannot be changed/);
    const before = (await q("select id from public.change_requests")).length;
    await asUser(admin, () => q("delete from public.change_requests"));
    expect((await q("select id from public.change_requests")).length).toBe(before);
  });

  it("allow internal-link changes, several at once and without a single page", async () => {
    const links = JSON.stringify([{ suggestion_id: "s1", source_path: "/services/x", anchor: "leak detection", context: "c" }]);
    const ins = () => asUser(editor, () => q<{ id: string; kind: string }>("insert into public.change_requests (kind, title, page_id, changes) values ('internal_link', 'Internal links: 1', null, $1) returning id, kind", [links]));
    const [a] = await ins(); const [b] = await ins();
    expect([a.kind, b.kind]).toEqual(["internal_link", "internal_link"]);
    await asUser(editor, () => expect(q("insert into public.change_requests (kind, title, changes) values ('redirect', 'x', $1)", [links])).rejects.toThrow(/change_requests_kind_check/));
    // the same workflow rules apply
    await expect(setStatus(editor, a.id, "approved")).rejects.toThrow(/not allowed/);
  });

  it("have a scheduled job", async () => {
    expect(await q("select module, enabled from public.scheduled_tasks where company_id = public.default_company_id() and task_key = 'change_requests'")).toEqual([{ module: "approvals", enabled: false }]);
  });
});

describe("approved changes that cannot be published", () => {
  it("are closed by the server with a note, which people cannot do", async () => {
    const [cr] = await create(editor, null);
    await setStatus(editor, cr.id, "pending_approval");
    await setStatus(admin2, cr.id, "approved");
    await expect(setStatus(admin, cr.id, "closed")).rejects.toThrow(/not allowed: approved → closed/);
    await setStatus(null, cr.id, "closed", "No link could be added automatically: the text is in the page template src/app/x.tsx");
    expect(await statusOf(cr.id)).toBe("closed");
    const [ev] = await q<{ actor_type: string; note: string }>("select actor_type, note from public.approval_events where change_request_id = $1 and to_status = 'closed'", [cr.id]);
    expect(ev).toEqual({ actor_type: "system", note: expect.stringContaining("page template") });
  });
});

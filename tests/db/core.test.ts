import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, editor: string, viewer: string, noRole: string;

const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.query<T>(sql, params)).rows;

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  noRole = await createUser(db, "norole@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  // a user whose profile row is missing has no role at all
  await db.query("delete from public.profiles where id = $1", [noRole]);
});

describe("schema and seed data", () => {
  it("seeds the company, settings and all scheduled tasks (disabled)", async () => {
    expect(await rows("select name from public.companies order by sort_order")).toEqual(
      [{ name: "Top Tier Technical Services LLC" }, { name: "Rapid Plumbers Dubai" }, { name: "AC Experts Dubai" }]);
    const [s] = await rows<{ gsc_site_url: string; timezone: string; locales: string[]; ai_monthly_budget_usd: string }>(
      "select gsc_site_url, timezone, locales, ai_monthly_budget_usd from public.seo_settings where company_id = public.default_company_id()");
    expect(s).toMatchObject({ gsc_site_url: "sc-domain:toptiertechservices.com", timezone: "Asia/Dubai", locales: ["en", "ar"] });
    expect(Number(s.ai_monthly_budget_usd)).toBe(100);
    const tasks = await rows<{ task_key: string; enabled: boolean }>("select task_key, enabled from public.scheduled_tasks");
    // the nine phase 1 jobs (later phases add more)
    expect(tasks.map((t) => t.task_key)).toEqual(expect.arrayContaining(["gsc_sync", "ga4_sync", "rank_tracking", "index_inspection",
      "technical_audit", "moz_weekly", "ai_visibility", "report_daily", "report_weekly"]));
    expect(tasks.every((t) => !t.enabled)).toBe(true);
  });

  it("makes the first user admin and later users viewers", async () => {
    const r = await rows<{ email: string; role: string }>("select email, role from public.profiles order by created_at, email");
    expect(r.find((p) => p.email === "admin@toptier.test")?.role).toBe("admin");
    expect(r.find((p) => p.email === "viewer@toptier.test")?.role).toBe("viewer");
  });

  it("rejects invalid settings values", async () => {
    await expect(db.query("update public.seo_settings set ga4_property_id = 'abc'")).rejects.toThrow();
    await expect(db.query("update public.seo_settings set locales = '{en,fr}'")).rejects.toThrow();
    await expect(db.query("update public.seo_settings set ai_monthly_budget_usd = -1")).rejects.toThrow();
  });
});

describe("row level security", () => {
  it("gives anonymous callers nothing", async () => {
    await as(db, "anon", null, async () => {
      for (const t of ["companies", "seo_settings", "seo_pages", "seo_keywords", "competitors", "activity_logs", "research_runs", "scheduled_tasks", "api_usage", "profiles"]) {
        expect((await rows(`select * from public.${t}`)).length, t).toBe(0);
      }
      await expect(db.query("insert into public.seo_keywords (keyword) values ('x')")).rejects.toThrow();
    });
  });

  it("gives a signed-in user without a role nothing but their own (missing) profile", async () => {
    await as(db, "authenticated", noRole, async () => {
      expect((await rows("select * from public.seo_settings")).length).toBe(0);
      expect((await rows("select * from public.profiles")).length).toBe(0);
    });
  });

  it("lets a viewer read but not write", async () => {
    await as(db, "authenticated", viewer, async () => {
      expect((await rows("select * from public.seo_settings")).length).toBe(1);
      expect((await rows("select * from public.profiles")).length).toBe(3);
      await expect(db.query("insert into public.seo_keywords (keyword) values ('ac repair dubai')")).rejects.toThrow(/row-level security/);
      await expect(db.query("insert into public.competitors (domain) values ('example.com')")).rejects.toThrow(/row-level security/);
      const upd = await db.query("update public.seo_settings set ai_monthly_budget_usd = 1");
      expect(upd.affectedRows).toBe(0);
      await expect(db.query("update public.profiles set role = 'admin' where id = $1", [viewer])).resolves.toMatchObject({ affectedRows: 0 });
    });
    const [p] = await rows<{ role: string }>("select role from public.profiles where id = $1", [viewer]);
    expect(p.role).toBe("viewer");
  });

  it("lets an editor manage keywords and competitors but not delete or change settings", async () => {
    await as(db, "authenticated", editor, async () => {
      await db.query("insert into public.seo_keywords (keyword, locale, tracked) values ('  AC Repair   Dubai ', 'en', true)");
      // same keyword with different spacing/case collides with the unique constraint
      await expect(db.query("insert into public.seo_keywords (keyword, locale) values ('ac repair dubai', 'en')")).rejects.toThrow(/seo_keywords_unique/);
      // the same text in another locale is a different keyword
      await db.query("insert into public.seo_keywords (keyword, locale) values ('ac repair dubai', 'ar')");
      await db.query("insert into public.competitors (domain, name) values ('competitor-ac.ae', 'Competitor AC')");
      await expect(db.query("insert into public.competitors (domain) values ('www.bad.com')")).rejects.toThrow();
      await expect(db.query("insert into public.competitors (domain) values ('Upper.com')")).rejects.toThrow();
      expect((await db.query("delete from public.seo_keywords")).affectedRows).toBe(0);
      expect((await db.query("update public.seo_settings set ai_monthly_budget_usd = 5")).affectedRows).toBe(0);
    });
    const [k] = await rows<{ keyword: string; normalized: string }>("select keyword, normalized from public.seo_keywords where locale = 'en'");
    expect(k).toEqual({ keyword: "AC Repair Dubai", normalized: "ac repair dubai" });
  });

  it("lets an admin change settings, and logs the change automatically", async () => {
    await as(db, "authenticated", admin, async () => {
      const r = await db.query("update public.seo_settings set ai_monthly_budget_usd = 150, ga4_property_id = '123456789'");
      expect(r.affectedRows).toBe(1);
      expect((await db.query("delete from public.seo_keywords where locale = 'ar'")).affectedRows).toBe(1);
    });
    const [log] = await rows<{ actor_type: string; actor_label: string; details: { changes: Record<string, { from: unknown; to: unknown }> } }>(
      "select actor_type, actor_label, details from public.activity_logs where action = 'settings.updated' order by created_at desc limit 1");
    expect(log.actor_type).toBe("user");
    expect(log.actor_label).toBe("admin@toptier.test");
    expect(log.details.changes.ga4_property_id).toEqual({ from: null, to: "123456789" });
    expect(Object.keys(log.details.changes).sort()).toEqual(["ai_monthly_budget_usd", "ga4_property_id"]);
  });

  it("does not let signed-in users write synced data or run logs directly", async () => {
    await as(db, "authenticated", admin, async () => {
      await expect(db.query("insert into public.seo_pages (url, path, locale) values ('https://www.toptiertechservices.com/', '/', 'en')")).rejects.toThrow(/row-level security/);
      await expect(db.query("insert into public.research_runs (module, trigger) values ('x', 'manual')")).rejects.toThrow(/row-level security/);
      await expect(db.query("insert into public.activity_logs (actor_type, module, action) values ('ai', 'x', 'fake')")).rejects.toThrow(/row-level security/);
      await expect(db.query("insert into public.api_usage (usage_date, provider) values (current_date, 'moz')")).rejects.toThrow(/row-level security/);
    });
  });
});

describe("activity log", () => {
  it("is append-only, even for the service role", async () => {
    await as(db, "service_role", null, async () => {
      await db.query("insert into public.activity_logs (actor_type, module, action) values ('system', 'test', 'test.event')");
      await expect(db.query("update public.activity_logs set action = 'changed'")).rejects.toThrow(/append-only/);
      await expect(db.query("delete from public.activity_logs")).rejects.toThrow(/append-only/);
    });
  });

  it("records the session user as the actor of log_activity, whatever is passed", async () => {
    await as(db, "authenticated", viewer, async () => {
      await db.query("select public.log_activity('keywords', 'keyword.viewed', 'keyword', null, '{\"note\":\"x\"}')");
    });
    const [l] = await rows<{ actor_id: string; actor_label: string; actor_type: string }>(
      "select actor_id, actor_label, actor_type from public.activity_logs where action = 'keyword.viewed'");
    expect(l).toEqual({ actor_id: viewer, actor_label: "viewer@toptier.test", actor_type: "user" });
  });

  it("refuses log_activity from anonymous callers and users without a role", async () => {
    await as(db, "anon", null, () => expect(db.query("select public.log_activity('x', 'y')")).rejects.toThrow());
    await as(db, "authenticated", noRole, () => expect(db.query("select public.log_activity('x', 'y')")).rejects.toThrow(/not allowed/));
  });
});

describe("roles", () => {
  it("only lets an admin change roles, and logs it", async () => {
    await as(db, "authenticated", editor, () =>
      expect(db.query("select public.set_user_role($1, 'admin')", [editor])).rejects.toThrow(/only an admin/));
    await as(db, "authenticated", admin, () => db.query("select public.set_user_role($1, 'editor')", [viewer]));
    expect((await rows<{ role: string }>("select role from public.profiles where id = $1", [viewer]))[0].role).toBe("editor");
    const [l] = await rows<{ details: Record<string, string> }>("select details from public.activity_logs where action = 'user.role_changed'");
    expect(l.details).toMatchObject({ from: "viewer", to: "editor", email: "viewer@toptier.test" });
    await as(db, "authenticated", admin, () => db.query("select public.set_user_role($1, 'viewer')", [viewer]));
  });

  it("refuses to remove the last admin and rejects unknown roles", async () => {
    await as(db, "authenticated", admin, async () => {
      await expect(db.query("select public.set_user_role($1, 'viewer')", [admin])).rejects.toThrow(/last admin/);
      await expect(db.query("select public.set_user_role($1, 'owner')", [viewer])).rejects.toThrow(/invalid role/);
    });
  });
});

describe("job runs and API usage", () => {
  it("allows one active run per module and records the result on the scheduled task", async () => {
    await as(db, "service_role", null, async () => {
      const [{ id }] = await rows<{ id: string }>("select public.start_run('search_console', 'gsc_sync', 'cron') as id");
      expect(id).toBeTruthy();
      const [{ id: second }] = await rows<{ id: string | null }>("select public.start_run('search_console', 'gsc_sync', 'cron') as id");
      expect(second).toBeNull();
      // a dry run is never blocked
      const [{ id: dry }] = await rows<{ id: string }>("select public.start_run('search_console', 'gsc_sync', 'manual', true) as id");
      expect(dry).toBeTruthy();
      await db.query("select public.finish_run($1, 'succeeded', '{\"rows\": 10}', '[]', 'ok', 0.5)", [id]);
      await expect(db.query("select public.finish_run($1, 'succeeded')", [id])).rejects.toThrow(/not running/);
      await expect(db.query("select public.finish_run($1, 'running')", [dry])).rejects.toThrow(/invalid final status/);
    });
    const [t] = await rows<{ last_status: string }>("select last_status from public.scheduled_tasks where task_key = 'gsc_sync'");
    expect(t.last_status).toBe("succeeded");
  });

  it("closes a run that died as 'timeout' so the next one can start", async () => {
    await as(db, "service_role", null, async () => {
      const [{ id }] = await rows<{ id: string }>("select public.start_run('analytics', 'ga4_sync', 'cron') as id");
      await db.query("update public.research_runs set started_at = now() - interval '2 hours' where id = $1", [id]);
      const [{ id: next }] = await rows<{ id: string }>("select public.start_run('analytics', 'ga4_sync', 'cron') as id");
      expect(next).toBeTruthy();
      const [old] = await rows<{ status: string }>("select status from public.research_runs where id = $1", [id]);
      expect(old.status).toBe("timeout");
    });
  });

  it("keeps run and usage functions away from signed-in users", async () => {
    await as(db, "authenticated", admin, async () => {
      await expect(db.query("select public.start_run('x')")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.record_api_usage('anthropic')")).rejects.toThrow(/permission denied/);
    });
  });

  it("accumulates API usage and reports the AI budget", async () => {
    await as(db, "service_role", null, async () => {
      await db.query("select public.record_api_usage('anthropic', 'assistant', 1, 1000, 0.25)");
      await db.query("select public.record_api_usage('anthropic', 'assistant', 2, 500, 0.50)");
    });
    const [u] = await rows<{ requests: number; units: string; cost_usd: string }>("select requests, units, cost_usd from public.api_usage");
    expect(u.requests).toBe(3);
    expect(Number(u.units)).toBe(1500);
    expect(Number(u.cost_usd)).toBeCloseTo(0.75);
    await as(db, "authenticated", viewer, async () => {
      const [{ s }] = await rows<{ s: { spent_usd: number; budget_usd: number } }>("select public.ai_budget_status() as s");
      expect(Number(s.spent_usd)).toBeCloseTo(0.75);
      expect(Number(s.budget_usd)).toBe(150);
    });
  });

  it("returns the dashboard overview under the caller's permissions", async () => {
    await as(db, "authenticated", viewer, async () => {
      const [{ o }] = await rows<{ o: Record<string, unknown> }>("select public.dashboard_overview() as o");
      expect(o).toMatchObject({ keywords: 1, tracked_keywords: 1, competitors: 1, pages: 0 });
      expect((o.last_runs as unknown[]).length).toBe(2);
    });
    await as(db, "anon", null, () => expect(db.query("select public.dashboard_overview()")).rejects.toThrow(/permission denied/));
  });
});

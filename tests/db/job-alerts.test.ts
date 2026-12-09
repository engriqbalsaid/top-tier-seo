import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const svc = <T>(fn: () => Promise<T>) => as(db, "service_role", null, fn);
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
});

describe("job failure alerts", () => {
  it("adds the alert settings with safe defaults that admins can change", async () => {
    const [s] = await q<{ failure_alerts_enabled: boolean; failure_alert_after: number }>("select failure_alerts_enabled, failure_alert_after from public.seo_settings");
    expect(s).toEqual({ failure_alerts_enabled: true, failure_alert_after: 3 });
    await asUser(admin, () => q("update public.seo_settings set failure_alert_after = 5"));
    await expect(asUser(admin, () => q("update public.seo_settings set failure_alert_after = 1"))).rejects.toThrow(/check/);
  });

  it("lets only the server record alerts, and every role read them", async () => {
    const [{ id: runId }] = await svc(() => q<{ id: string }>("select public.start_run('search_console', 'gsc_sync', 'cron', false, null) as id"));
    await svc(() => q("insert into public.job_alerts (task_key, run_id, failures, reason, emailed, recipients) values ('gsc_sync', $1, 3, 'credentials', true, 1)", [runId]));
    await expect(asUser(admin, () => q("insert into public.job_alerts (task_key, failures, reason) values ('gsc_sync', 3, 'network')"))).rejects.toThrow(/row-level security/);
    const rows = await asUser(viewer, () => q<{ task_key: string; reason: string }>("select task_key, reason from public.job_alerts"));
    expect(rows).toEqual([{ task_key: "gsc_sync", reason: "credentials" }]);
    expect(await as(db, "anon", null, () => q("select * from public.job_alerts"))).toEqual([]);
  });
});

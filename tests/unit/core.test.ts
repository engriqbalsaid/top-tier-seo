import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import { CURRENT_PHASE, MODULES, findModule, hrefFor } from "@/lib/modules";
import { roleAtLeast } from "@/lib/roles";
import { fieldErrors, roleChangeSchema, settingsSchema, signInSchema, taskToggleSchema } from "@/lib/schemas";

const validSettings = {
  gsc_site_url: "sc-domain:toptiertechservices.com", ga4_property_id: "412345678", target_location: "Dubai, United Arab Emirates",
  ai_monthly_budget_usd: "100", moz_monthly_row_limit: "", report_recipients: "a@toptier.ae, b@toptier.ae",
  daily_report_enabled: "on",
};

describe("settings validation", () => {
  it("accepts a valid form and normalises values", () => {
    const r = settingsSchema.parse(validSettings);
    expect(r).toMatchObject({
      ai_monthly_budget_usd: 100, moz_monthly_row_limit: null, report_recipients: ["a@toptier.ae", "b@toptier.ae"],
      daily_report_enabled: true, weekly_report_enabled: false, failure_alerts_enabled: false, failure_alert_after: 3,
    });
    expect(settingsSchema.parse({ ...validSettings, failure_alerts_enabled: "on", failure_alert_after: "5" })).toMatchObject({ failure_alerts_enabled: true, failure_alert_after: 5 });
    expect(settingsSchema.safeParse({ ...validSettings, failure_alert_after: "1" }).success).toBe(false);
    // Business Profile name and CID for the map pack: trimmed, empty clears, missing leaves them unchanged
    expect(settingsSchema.parse({ ...validSettings, business_name: "  Top Tier Technical Services ", business_cid: "" }))
      .toMatchObject({ business_name: "Top Tier Technical Services", business_cid: null });
    expect("business_name" in settingsSchema.parse(validSettings)).toBe(false);
    expect(fieldErrors(settingsSchema.safeParse({ ...validSettings, business_cid: "cid=123" }).error!).business_cid).toMatch(/number after cid=/);
  });

  it("turns empty optional fields into null", () => {
    const r = settingsSchema.parse({ ...validSettings, gsc_site_url: "  ", ga4_property_id: "" });
    expect(r.gsc_site_url).toBeNull();
    expect(r.ga4_property_id).toBeNull();
  });

  it("rejects bad values with a message per field", () => {
    const r = settingsSchema.safeParse({
      ...validSettings, gsc_site_url: "toptiertechservices.com", ga4_property_id: "G-ABC123",
      ai_monthly_budget_usd: "-5", report_recipients: "not-an-email",
    });
    expect(r.success).toBe(false);
    const e = fieldErrors(r.error!);
    expect(Object.keys(e).sort()).toEqual(["ai_monthly_budget_usd", "ga4_property_id", "gsc_site_url", "report_recipients"]);
    expect(e.report_recipients).toMatch(/not a valid email/);
  });

  it("validates sign-in, role change and task toggle input", () => {
    expect(signInSchema.safeParse({ email: "x", password: "y" }).success).toBe(false);
    expect(roleChangeSchema.safeParse({ user_id: "not-a-uuid", role: "admin" }).success).toBe(false);
    expect(roleChangeSchema.safeParse({ user_id: "6f1c2c1e-8a4b-4c33-9a7e-2f1d3b4c5d6e", role: "owner" }).success).toBe(false);
    expect(taskToggleSchema.parse({ task_key: "gsc_sync", enabled: "true" })).toEqual({ task_key: "gsc_sync", enabled: true });
    expect(taskToggleSchema.safeParse({ task_key: "drop table", enabled: "true" }).success).toBe(false);
  });
});

describe("roles", () => {
  it("ranks admin > editor > viewer", () => {
    expect(roleAtLeast("admin", "editor")).toBe(true);
    expect(roleAtLeast("editor", "editor")).toBe(true);
    expect(roleAtLeast("viewer", "editor")).toBe(false);
    expect(roleAtLeast(null, "viewer")).toBe(false);
    expect(roleAtLeast("owner" as never, "viewer")).toBe(false);
  });
});

describe("module registry", () => {
  it("has the 16 planned modules, page check, activity and settings, with unique slugs", () => {
    expect(MODULES.length).toBe(20);
    expect(new Set(MODULES.map((m) => m.slug)).size).toBe(MODULES.length);
    expect(findModule("approvals")?.phase).toBe(6);
    expect(findModule("local-seo")?.group).toBe("Authority");
    expect(hrefFor(findModule("")!)).toBe("/");
  });

  it("gives every module that is live in the current phase its own page", () => {
    const appDir = path.resolve(import.meta.dirname, "../../src/app/(app)");
    for (const m of MODULES.filter((m) => m.phase <= CURRENT_PHASE)) {
      const page = path.join(appDir, m.slug, "page.tsx");
      expect(existsSync(page), `${m.slug || "home"} needs ${page}`).toBe(true);
    }
  });
});

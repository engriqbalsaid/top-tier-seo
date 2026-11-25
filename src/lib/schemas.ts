import { z } from "zod";

const optionalText = (schema: z.ZodString) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? null : typeof v === "string" ? v.trim() : v), schema.nullable());

const checkbox = z.preprocess((v) => v === "on" || v === "true" || v === true, z.boolean());

export const signInSchema = z.object({
  email: z.email("Enter a valid email address").max(254),
  password: z.string().min(1, "Enter your password").max(200),
});

export const settingsSchema = z.object({
  gsc_site_url: optionalText(
    z.string().max(200).regex(/^(sc-domain:[a-z0-9.-]+|https:\/\/.+)$/, "Use sc-domain:example.com or a full https:// URL prefix"),
  ),
  ga4_property_id: optionalText(z.string().regex(/^[0-9]{6,15}$/, "The GA4 property ID is a number, e.g. 412345678")),
  target_location: z.string().trim().min(2, "Required").max(120),
  ai_monthly_budget_usd: z.coerce.number({ error: "Enter a number" }).min(0, "Cannot be negative").max(10000, "Maximum 10,000"),
  moz_monthly_row_limit: z.preprocess(
    (v) => (v === "" || v == null ? null : v),
    z.coerce.number().int("Whole number").positive("Must be positive").max(100_000_000).nullable(),
  ),
  report_recipients: z.preprocess(
    (v) => (typeof v === "string" ? v.split(/[,\s;]+/).map((s) => s.trim()).filter(Boolean) : v),
    z.array(z.email("One of the report recipients is not a valid email")).max(10, "At most 10 recipients"),
  ),
  daily_report_enabled: checkbox,
  weekly_report_enabled: checkbox,
});
export type SettingsInput = z.infer<typeof settingsSchema>;

export const roleChangeSchema = z.object({
  user_id: z.uuid(),
  role: z.enum(["admin", "editor", "viewer"]),
});

export const taskToggleSchema = z.object({
  task_key: z.string().regex(/^[a-z0-9_]+$/),
  enabled: checkbox,
});

/** Flattens Zod issues into { field: firstMessage }, keyed by the form field (an error on list item 2 belongs to the list's field). */
export function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) out[String(issue.path[0] ?? "_")] ??= issue.message;
  return out;
}

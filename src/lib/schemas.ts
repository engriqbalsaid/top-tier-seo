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
  failure_alerts_enabled: checkbox,
  failure_alert_after: z.preprocess((v) => (v === "" || v == null ? 3 : v),
    z.coerce.number({ error: "Enter a number" }).int("Whole number").min(2, "At least 2").max(10, "At most 10")),
  // optional: a form without these fields leaves them unchanged (an empty field clears them)
  business_name: optionalText(z.string().min(2, "At least 2 characters").max(120, "At most 120 characters")).optional(),
  business_cid: optionalText(z.string().regex(/^[0-9]{5,25}$/, "The CID is the number after cid= in your Google Maps link")).optional(),
  business_phone: optionalText(z.string().regex(/^\+?[0-9 ()-]{7,25}$/, "Digits, spaces, + ( ) - only, e.g. +971 4 123 4567")).optional(),
  business_address: optionalText(z.string().min(5, "At least 5 characters").max(300, "At most 300 characters")).optional(),
  business_summary: optionalText(z.string().min(40, "At least 40 characters").max(2000, "At most 2000 characters")).optional(),
  gbp_location_id: optionalText(z.string().regex(/^[0-9]{5,30}$/, "The number only, from locations/<number>")).optional(),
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

// ------------------------------------------------------------------ phase 3
const uuidOrNull = z.preprocess((v) => (v === "" || v == null ? null : v), z.uuid().nullable());

export const addKeywordsSchema = z.object({
  keywords: z.string().transform((s) => [...new Set(s.split(/[\n,]+/).map((k) => k.trim().replace(/\s+/g, " ")).filter(Boolean))])
    .pipe(z.array(z.string().max(200, "A keyword is longer than 200 characters")).min(1, "Enter at least one keyword").max(200, "At most 200 keywords at a time")),
  locale: z.enum(["en", "ar"]),
  tracked: checkbox,
  cluster: optionalText(z.string().max(80)),
});

export const updateKeywordSchema = z.object({
  id: z.uuid(),
  tracked: checkbox,
  intent: z.preprocess((v) => (v === "" ? null : v), z.enum(["informational", "commercial", "transactional", "navigational", "local"]).nullable()),
  cluster: optionalText(z.string().max(80)),
  target_page_id: uuidOrNull,
});

export const trackQuerySchema = z.object({ query: z.string().trim().min(1).max(200), locale: z.enum(["en", "ar"]) });

export const competitorSchema = z.object({
  domain: z.string().trim().toLowerCase()
    .transform((d) => d.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, ""))
    .pipe(z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/, "Enter a domain such as example.ae")),
  name: optionalText(z.string().max(100)),
});

export const opportunitySchema = z.object({
  domain: z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/),
  status: z.enum(["new", "contacting", "won", "rejected"]),
  notes: optionalText(z.string().max(2000)),
});

const domainField = z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "Enter a domain such as example.com");
const httpsUrl = z.string().max(500).regex(/^https:\/\/[^\s]+$/, "Use a full https:// address");

/** A person's decision on a backlink domain; "clear" removes it so the rules decide again. */
export const domainReviewSchema = z.object({
  domain: domainField,
  decision: z.enum(["disavow", "keep", "clear"]),
  note: optionalText(z.string().max(500)).optional(),
});

export const citationUpdateSchema = z.object({
  id: z.uuid(),
  status: z.enum(["todo", "submitted", "live", "not_suitable"]),
  listing_url: optionalText(httpsUrl),
  notes: optionalText(z.string().max(1000)),
});

export const citationNapSchema = z.object({
  id: z.uuid(),
  listed_name: optionalText(z.string().max(200, "At most 200 characters")).optional(),
  listed_address: optionalText(z.string().max(400, "At most 400 characters")).optional(),
  listed_phone: optionalText(z.string().max(40, "At most 40 characters")
    .refine((v) => (v.match(/\d/g) ?? []).length >= 7, "Enter the phone number the listing shows (at least 7 digits)")).optional(),
});

export const citationAddSchema = z.object({
  name: z.string().trim().min(2, "At least 2 characters").max(120),
  url: optionalText(httpsUrl),
  category: z.enum(["map", "directory", "chamber", "marketplace", "social", "partner"]),
  description: optionalText(z.string().max(500)).optional(),
});

export const dismissSchema = z.object({ query_id: z.uuid(), note: optionalText(z.string().max(500)) });

// ------------------------------------------------------------------ phase 4
export const suggestionStatusSchema = z.object({
  id: z.uuid(),
  status: z.enum(["new", "planned", "done", "dismissed"]),
});

// ------------------------------------------------------------- growth opportunities
export const growthStatusSchema = z.object({
  query_id: z.uuid(),
  status: z.enum(["new", "planned", "in_progress", "done", "dismissed"]),
  note: optionalText(z.string().max(500)).optional(),
});

// ------------------------------------------------------------- keyword ideas (Moz suggestions; older ones from Google Ads)
export const keywordIdeaSchema = z.object({ id: z.uuid(), action: z.enum(["track", "dismiss", "restore"]) });

import "server-only";

/**
 * Which integrations are configured. Only booleans leave this module: secret values are never
 * returned, logged or sent to the browser.
 */
export function supabaseConfigured(): boolean {
  return !!process.env.NEXT_PUBLIC_SUPABASE_URL && !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
}

export function serviceRoleConfigured(): boolean {
  return supabaseConfigured() && !!process.env.SUPABASE_SERVICE_ROLE_KEY;
}

export type IntegrationKey = "supabase" | "service_role" | "anthropic" | "google" | "pagespeed" | "moz" | "google_ads" | "serper" | "indexnow" | "github" | "email" | "cron";

export interface IntegrationStatus {
  key: IntegrationKey;
  label: string;
  configured: boolean;
  required: boolean;
  phase: number;
  hint: string;
}

const has = (...names: string[]) => names.every((n) => !!process.env[n] && process.env[n]!.trim() !== "");

/**
 * Integrations used only by scheduled jobs may keep their keys in the standalone runner's env file instead of
 * the web app's environment. For those, a successful job run also counts as "configured". Pass the task keys that succeeded.
 */
const RUNNER_TASKS: Partial<Record<IntegrationKey, string[]>> = {
  google: ["gsc_sync", "ga4_sync", "index_inspection"], moz: ["moz_weekly"], google_ads: ["google_ads_keywords"], serper: ["rank_tracking"],
};

export function integrationStatus(succeededTasks: string[] = []): IntegrationStatus[] {
  return integrationList().map((i) => (
    i.configured || !(RUNNER_TASKS[i.key] ?? []).some((t) => succeededTasks.includes(t)) ? i : { ...i, configured: true }
  ));
}

function integrationList(): IntegrationStatus[] {
  return [
    { key: "supabase", label: "Supabase (database & login)", configured: supabaseConfigured(), required: true, phase: 1, hint: "NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY" },
    { key: "service_role", label: "Supabase service role (server jobs)", configured: serviceRoleConfigured(), required: true, phase: 1, hint: "SUPABASE_SERVICE_ROLE_KEY" },
    { key: "cron", label: "Scheduled jobs secret", configured: (process.env.CRON_SECRET ?? "").length >= 32, required: true, phase: 1, hint: "CRON_SECRET (at least 32 characters)" },
    { key: "google", label: "Google Search Console & GA4", configured: has("GOOGLE_SERVICE_ACCOUNT_JSON_B64"), required: true, phase: 2, hint: "GOOGLE_SERVICE_ACCOUNT_JSON_B64" },
    { key: "pagespeed", label: "PageSpeed Insights", configured: has("PAGESPEED_API_KEY"), required: false, phase: 4, hint: "PAGESPEED_API_KEY" },
    { key: "moz", label: "Moz API (backlinks and Domain Authority)", configured: has("MOZ_API_TOKEN"), required: true, phase: 3, hint: "MOZ_API_TOKEN" },
    { key: "google_ads", label: "Google Ads API (Keyword Planner volumes and ideas)", configured: has("GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"), required: false, phase: 3,
      hint: "GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_REFRESH_TOKEN, GOOGLE_ADS_CUSTOMER_ID (+ GOOGLE_ADS_LOGIN_CUSTOMER_ID for a manager account)" },
    { key: "indexnow", label: "IndexNow (Bing and others; key file on the website)", configured: has("INDEXNOW_KEY"), required: false, phase: 2, hint: "INDEXNOW_KEY" },
    { key: "serper", label: "Serper (daily rank tracking)", configured: has("SERPER_API_KEY"), required: false, phase: 3, hint: "SERPER_API_KEY" },
    { key: "anthropic", label: "Claude API", configured: has("ANTHROPIC_API_KEY"), required: true, phase: 5, hint: "ANTHROPIC_API_KEY" },
    { key: "github", label: "GitHub App (pull requests on top-tier)", configured: has("GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY_B64", "GITHUB_APP_INSTALLATION_ID"), required: true, phase: 6, hint: "GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_B64, GITHUB_APP_INSTALLATION_ID" },
    { key: "email", label: "Report emails (Resend)", configured: has("RESEND_API_KEY", "NOTIFY_EMAIL_FROM"), required: false, phase: 5, hint: "RESEND_API_KEY, NOTIFY_EMAIL_FROM" },
  ];
}

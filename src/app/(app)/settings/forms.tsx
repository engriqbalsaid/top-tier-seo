"use client";

import { useActionState } from "react";
import { runTaskNow, setUserRole, toggleScheduledTask, updateAutomation, updateSettings } from "@/app/actions/settings";
import type { ActionState } from "@/app/actions/types";
import { Button, Input, Label } from "@/components/ui";
import { cn } from "@/lib/utils";

function Message({ state }: { state: ActionState }) {
  if (!state?.message) return null;
  return <p role="status" className={cn("text-sm", state.ok ? "text-success" : "text-error")}>{state.message}</p>;
}

function Field({ name, label, hint, error, ...props }: { name: string; label: string; hint?: string; error?: string } & React.ComponentProps<"input">) {
  return (
    <div>
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} aria-invalid={!!error} aria-describedby={error || hint ? `${name}-help` : undefined} {...props} />
      {(error || hint) && <p id={`${name}-help`} className={cn("mt-1 text-xs", error ? "text-error" : "text-ink-500")}>{error ?? hint}</p>}
    </div>
  );
}

export interface SettingsValues {
  gsc_site_url: string | null;
  ga4_property_id: string | null;
  target_location: string;
  ai_monthly_budget_usd: number;
  moz_monthly_row_limit: number | null;
  report_recipients: string[];
  daily_report_enabled: boolean;
  weekly_report_enabled: boolean;
  failure_alerts_enabled: boolean;
  failure_alert_after: number;
  business_name: string | null;
  business_cid: string | null;
  business_phone: string | null;
  business_address: string | null;
  gbp_location_id: string | null;
  business_summary: string | null;
}

export function SettingsForm({ values, canEdit }: { values: SettingsValues; canEdit: boolean }) {
  const [state, action, pending] = useActionState(updateSettings, null);
  const e = state?.fieldErrors ?? {};
  return (
    <form action={action} className="space-y-5">
      <fieldset disabled={!canEdit || pending} className="grid gap-4 sm:grid-cols-2">
        <Field name="gsc_site_url" label="Search Console property" defaultValue={values.gsc_site_url ?? ""}
          placeholder="sc-domain:example.com" hint="Domain property (sc-domain:…) or URL prefix" error={e.gsc_site_url} />
        <Field name="ga4_property_id" label="GA4 property ID" defaultValue={values.ga4_property_id ?? ""}
          placeholder="412345678" inputMode="numeric" hint="GA4 Admin → Property settings" error={e.ga4_property_id} />
        <Field name="target_location" label="Target location" defaultValue={values.target_location} error={e.target_location} />
        <Field name="ai_monthly_budget_usd" label="Monthly AI budget cap (USD)" type="number" min={0} step="1"
          defaultValue={values.ai_monthly_budget_usd} hint="AI features stop when this month's spend reaches the cap" error={e.ai_monthly_budget_usd} />
        <Field name="moz_monthly_row_limit" label="Moz monthly quota (rows)" type="number" min={1} step="1"
          defaultValue={values.moz_monthly_row_limit ?? ""} hint="From your Moz API plan; jobs stop before exceeding it" error={e.moz_monthly_row_limit} />
        <Field name="report_recipients" label="Report recipients" defaultValue={values.report_recipients.join(", ")}
          placeholder="you@example.com" hint="Comma-separated emails" error={e.report_recipients} />
        <Field name="business_name" label="Google Business Profile name" defaultValue={values.business_name ?? ""}
          placeholder="Exactly as on Google Maps" hint="Used to find your listing in the map pack" error={e.business_name} />
        <Field name="business_cid" label="Google Maps CID (optional)" defaultValue={values.business_cid ?? ""} inputMode="numeric"
          placeholder="1234567890123456789" hint="The number after cid= in your Maps link; the most exact match" error={e.business_cid} />
        <Field name="business_phone" label="Business phone" defaultValue={values.business_phone ?? ""} inputMode="tel"
          placeholder="+971 4 123 4567" hint="As on Google Maps; directory listings are checked against it" error={e.business_phone} />
        <Field name="business_address" label="Business address" defaultValue={values.business_address ?? ""}
          placeholder="Office 12, Al Quoz Industrial Area 3, Dubai" hint="As on Google Maps; used for the NAP check" error={e.business_address} />
        <Field name="gbp_location_id" label="Business Profile location ID (optional)" defaultValue={values.gbp_location_id ?? ""} inputMode="numeric"
          placeholder="Only needed if the account manages several" hint="The number from locations/<number>; found automatically when there is one" error={e.gbp_location_id} />
        <div className="sm:col-span-2">
          <Label htmlFor="business_summary">What the business does</Label>
          <textarea id="business_summary" name="business_summary" rows={6} defaultValue={values.business_summary ?? ""} maxLength={2000}
            aria-invalid={!!e.business_summary} aria-describedby="business_summary-help"
            className="w-full rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm text-ink-900 focus:border-red-500 focus:outline-none disabled:bg-ink-50" />
          <p id="business_summary-help" className={cn("mt-1 text-xs", e.business_summary ? "text-error" : "text-ink-500")}>
            {e.business_summary ?? "Services, areas, languages of the website and where leads come from. The AI assistant and the AI writers use it to describe this website."}
          </p>
        </div>
        <div className="flex flex-wrap gap-6 sm:col-span-2">
          <label className="flex items-center gap-2 text-sm text-ink-700">
            <input type="checkbox" name="daily_report_enabled" defaultChecked={values.daily_report_enabled} className="size-4 accent-red-600" />
            Daily report
          </label>
          <label className="flex items-center gap-2 text-sm text-ink-700">
            <input type="checkbox" name="weekly_report_enabled" defaultChecked={values.weekly_report_enabled} className="size-4 accent-red-600" />
            Weekly report
          </label>
        </div>
        <div className="flex flex-wrap items-end gap-3 sm:col-span-2">
          <label className="flex items-center gap-2 pb-2 text-sm text-ink-700">
            <input type="checkbox" name="failure_alerts_enabled" defaultChecked={values.failure_alerts_enabled} className="size-4 accent-red-600" />
            Email the report recipients when a scheduled job fails
          </label>
          <div className="w-40">
            <Field name="failure_alert_after" label="times in a row" type="number" min={2} max={10} step="1"
              defaultValue={values.failure_alert_after} error={e.failure_alert_after} />
          </div>
          <p className="basis-full text-xs text-ink-500">At most one email per job per day. Needs Resend (Settings → Integrations); without it the alert is still listed under Job failures.</p>
        </div>
      </fieldset>
      {canEdit ? (
        <div className="flex items-center gap-4">
          <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save settings"}</Button>
          <Message state={state} />
        </div>
      ) : <p className="text-sm text-ink-500">Only administrators can change settings.</p>}
    </form>
  );
}

export function RoleForm({ userId, role, disabled }: { userId: string; role: string; disabled: boolean }) {
  const [state, action, pending] = useActionState(setUserRole, null);
  return (
    <form action={action} className="flex flex-wrap items-center justify-end gap-2">
      <input type="hidden" name="user_id" value={userId} />
      <select name="role" defaultValue={role} disabled={disabled || pending} aria-label="Role"
        className="h-8 rounded-lg border border-ink-200 bg-white px-2 text-sm disabled:bg-ink-50">
        <option value="admin">admin</option>
        <option value="editor">editor</option>
        <option value="viewer">viewer</option>
      </select>
      {!disabled && <Button type="submit" variant="secondary" className="h-8 px-3" disabled={pending}>Save</Button>}
      <Message state={state} />
    </form>
  );
}

export function TaskToggle({ taskKey, enabled, disabled }: { taskKey: string; enabled: boolean; disabled: boolean }) {
  const [state, action, pending] = useActionState(toggleScheduledTask, null);
  return (
    <form action={action} className="flex items-center justify-end gap-2">
      <input type="hidden" name="task_key" value={taskKey} />
      <input type="hidden" name="enabled" value={enabled ? "false" : "true"} />
      {state && !state.ok && <Message state={state} />}
      <Button type="submit" variant={enabled ? "secondary" : "primary"} className="h-8 px-3" disabled={disabled || pending}>
        {enabled ? "Disable" : "Enable"}
      </Button>
    </form>
  );
}

export function RunNow({ taskKey }: { taskKey: string }) {
  const [state, action, pending] = useActionState(runTaskNow, null);
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="task_key" value={taskKey} />
      <Button type="submit" variant="secondary" className="h-8 px-3" disabled={pending || !!state?.ok}>
        {pending ? "Starting…" : state?.ok ? "Started" : "Run now"}
      </Button>
      <Message state={state} />
    </form>
  );
}

export interface AutomationValues { automation_mode: "off" | "draft" | "auto"; automation_daily_pages: number; automation_score_threshold: number; automation_opportunities: boolean }

const MODES = [
  { value: "off", label: "Off", text: "Nothing is changed automatically." },
  { value: "draft", label: "Draft for approval", text: "Every night, new titles and descriptions (English + Arabic), internal links and cannibalization fixes are written and wait in the Approval center for an admin." },
  { value: "auto", label: "Fully automatic", text: "The same changes are approved and merged into the website automatically once the website's checks (Arabic, lint, build) pass. Nobody reviews them before they go live." },
] as const;

export function AutomationForm({ values, canEdit }: { values: AutomationValues; canEdit: boolean }) {
  const [state, action, pending] = useActionState(updateAutomation, null);
  const e = state?.fieldErrors ?? {};
  return (
    <form action={action} className="space-y-4">
      <fieldset className="space-y-2" disabled={!canEdit}>
        <legend className="mb-1 text-sm font-medium text-ink-900">Mode</legend>
        {MODES.map((m) => (
          <label key={m.value} className={cn("flex cursor-pointer gap-3 rounded-lg border p-3 text-sm", m.value === "auto" ? "border-red-200" : "border-ink-200")}>
            <input type="radio" name="automation_mode" value={m.value} defaultChecked={values.automation_mode === m.value} className="mt-0.5 accent-red-700" />
            <span><span className="font-medium text-ink-900">{m.label}</span><span className="block text-ink-600">{m.text}</span></span>
          </label>
        ))}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field name="automation_daily_pages" label="Pages per night" type="number" min={1} max={50} step="1" defaultValue={values.automation_daily_pages}
          hint="1–50. About $0.10–0.40 of AI each, within the monthly AI budget" error={e.automation_daily_pages} disabled={!canEdit} />
        <Field name="automation_score_threshold" label="Fix pages scoring below" type="number" min={50} max={100} step="1" defaultValue={values.automation_score_threshold}
          hint="Content optimisation score" error={e.automation_score_threshold} disabled={!canEdit} />
      </div>
      <label className="flex items-start gap-2 text-sm text-ink-800">
        <input type="checkbox" name="automation_opportunities" defaultChecked={values.automation_opportunities} disabled={!canEdit} className="mt-0.5 size-4 accent-red-700" />
        <span>
          <span className="font-medium text-ink-900">Work through SEO opportunities</span>
          <span className="block text-ink-600">Each night&apos;s pages go first to the best open opportunities, following their recommended actions: searches on page 1 with no clicks (A) get a title and description that win the click; page-2 searches (B) get their words into the title and H1 when missing, and a new section that answers them (English + Arabic, service pages) when the page text never mentions them. Page-2 searches and strong page 3–5 searches also get internal links that use their words. Pages left over go to low content scores.</span>
        </span>
      </label>
      <p className="text-xs text-ink-500">
        Automatic changes: page titles and meta descriptions (when they are why a page scores low), a new section for page-2 searches the page never mentions, internal links, and cannibalization fixes for up to 3 searches a night
        (the competing pages link to the main page and get titles that stop targeting the search; duplicate pages, which need a 301 and a merge, are left to you). A page is changed at most once in 30 days.
        Other body text (intros, FAQs, rewrites) is not changed automatically; it stays as AI drafts on each page. Every change is in the Approval center and the Activity log.
        Fully automatic mode needs the GitHub App&apos;s &ldquo;Checks: Read-only&rdquo; permission and the <code>auto_optimize</code> and <code>change_requests</code> cron jobs.
      </p>
      {canEdit && <div className="flex items-center gap-3"><Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save automation"}</Button><Message state={state} /></div>}
    </form>
  );
}

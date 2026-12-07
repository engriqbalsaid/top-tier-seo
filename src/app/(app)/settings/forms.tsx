"use client";

import { useActionState } from "react";
import { runTaskNow, setUserRole, testGoogleAds, toggleScheduledTask, updateAutomation, updateSettings } from "@/app/actions/settings";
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
}

export function SettingsForm({ values, canEdit }: { values: SettingsValues; canEdit: boolean }) {
  const [state, action, pending] = useActionState(updateSettings, null);
  const e = state?.fieldErrors ?? {};
  return (
    <form action={action} className="space-y-5">
      <fieldset disabled={!canEdit || pending} className="grid gap-4 sm:grid-cols-2">
        <Field name="gsc_site_url" label="Search Console property" defaultValue={values.gsc_site_url ?? ""}
          placeholder="sc-domain:toptiertechservices.com" hint="Domain property (sc-domain:…) or URL prefix" error={e.gsc_site_url} />
        <Field name="ga4_property_id" label="GA4 property ID" defaultValue={values.ga4_property_id ?? ""}
          placeholder="412345678" inputMode="numeric" hint="GA4 Admin → Property settings" error={e.ga4_property_id} />
        <Field name="target_location" label="Target location" defaultValue={values.target_location} error={e.target_location} />
        <Field name="ai_monthly_budget_usd" label="Monthly AI budget cap (USD)" type="number" min={0} step="1"
          defaultValue={values.ai_monthly_budget_usd} hint="AI features stop when this month's spend reaches the cap" error={e.ai_monthly_budget_usd} />
        <Field name="moz_monthly_row_limit" label="Moz monthly quota (rows)" type="number" min={1} step="1"
          defaultValue={values.moz_monthly_row_limit ?? ""} hint="From your Moz API plan; jobs stop before exceeding it" error={e.moz_monthly_row_limit} />
        <Field name="report_recipients" label="Report recipients" defaultValue={values.report_recipients.join(", ")}
          placeholder="you@toptiertechservices.com" hint="Comma-separated emails" error={e.report_recipients} />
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
  { value: "draft", label: "Draft for approval", text: "Every night, new titles and descriptions (English + Arabic) and internal links are written and wait in the Approval center for an admin." },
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
        <Field name="automation_daily_pages" label="Pages per night" type="number" min={1} max={20} step="1" defaultValue={values.automation_daily_pages}
          hint="About $0.10–0.30 of AI each, within the monthly AI budget" error={e.automation_daily_pages} disabled={!canEdit} />
        <Field name="automation_score_threshold" label="Fix pages scoring below" type="number" min={50} max={100} step="1" defaultValue={values.automation_score_threshold}
          hint="Content optimisation score" error={e.automation_score_threshold} disabled={!canEdit} />
      </div>
      <label className="flex items-start gap-2 text-sm text-ink-800">
        <input type="checkbox" name="automation_opportunities" defaultChecked={values.automation_opportunities} disabled={!canEdit} className="mt-0.5 size-4 accent-red-700" />
        <span>
          <span className="font-medium text-ink-900">Work through SEO opportunities</span>
          <span className="block text-ink-600">Up to half of each night&apos;s pages go to the best open opportunities: searches on page 1 with no clicks (A) get a title and description that win the click; page-2 searches (B) get their words into the title and H1. Strong page 2–5 searches also get internal links that use their words.</span>
        </span>
      </label>
      <p className="text-xs text-ink-500">
        Automatic changes: page titles and meta descriptions (when they are why a page scores low) and internal links. A page is changed at most once in 30 days.
        Body text, headings and new sections are not changed automatically; they stay as AI drafts on each page. Every change is in the Approval center and the Activity log.
        Fully automatic mode needs the GitHub App&apos;s &ldquo;Checks: Read-only&rdquo; permission and the <code>auto_optimize</code> and <code>change_requests</code> cron jobs.
      </p>
      {canEdit && <div className="flex items-center gap-3"><Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save automation"}</Button><Message state={state} /></div>}
    </form>
  );
}

/** Google Ads connection test (admins): each check with its result, as reported by the server. */
export function AdsConnectionTest() {
  const [state, action, pending] = useActionState(testGoogleAds, null);
  return (
    <form action={action} className="basis-full space-y-2 ps-7">
      <Button type="submit" variant="secondary" className="h-8 px-3" disabled={pending}>{pending ? "Testing…" : "Test Google Ads connection"}</Button>
      {state && (
        <ul role="status" className="space-y-1 text-xs">
          {state.checks.map((c) => (
            <li key={c.name} className={c.ok ? "text-ink-700" : "text-error"}>
              <span className={c.ok ? "text-success" : "text-error"}>{c.ok ? "✔" : "✘"}</span> <span className="font-medium">{c.name}:</span> {c.detail}
            </li>
          ))}
          {state.ok && <li className="text-success">Connected: keyword research can run.</li>}
        </ul>
      )}
    </form>
  );
}

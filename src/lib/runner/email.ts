// Email through Resend, used by the runner (reports, job failure alerts). Outside Next.js: no server-only imports.

type Env = Record<string, string | undefined>;

/** True when Resend is configured (RESEND_API_KEY and NOTIFY_EMAIL_FROM). Only a boolean is ever reported. */
export const emailConfigured = (env: Env) => !!env.RESEND_API_KEY && !!env.NOTIFY_EMAIL_FROM;

/** Recipients from Settings, or NOTIFY_EMAIL_TO when Settings has none. */
export function recipients(fromSettings: string[] | null | undefined, env: Env): string[] {
  return fromSettings?.length ? fromSettings : (env.NOTIFY_EMAIL_TO ?? "").split(/[,\s]+/).filter(Boolean);
}

export async function sendEmail(fetchImpl: typeof fetch, env: Env, to: string[], subject: string, html: string): Promise<void> {
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: env.NOTIFY_EMAIL_FROM, to, subject, html }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

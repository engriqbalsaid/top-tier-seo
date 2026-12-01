// Google service-account authentication (OAuth 2.0 JWT bearer flow) with Node's crypto, no SDK.
// Used by the scheduled runner only. The private key never leaves this process and is never logged.
import { createSign } from "node:crypto";

export const SCOPES = {
  searchConsole: "https://www.googleapis.com/auth/webmasters.readonly",
  /** Read-write Search Console scope: needed only to submit sitemaps (the service account needs Full or Owner permission). */
  searchConsoleWrite: "https://www.googleapis.com/auth/webmasters",
  analytics: "https://www.googleapis.com/auth/analytics.readonly",
} as const;

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export class GoogleConfigError extends Error {}

/** Reads GOOGLE_SERVICE_ACCOUNT_JSON_B64 (the JSON key file, base64-encoded on one line). */
export function serviceAccountFromEnv(env: Record<string, string | undefined>): ServiceAccount {
  // Tolerates the usual ways a long value gets mangled when pasted into a hosting panel: surrounding quotes,
  // spaces or line breaks inside the base64, or the JSON file pasted as is instead of base64.
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON_B64?.trim().replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
  if (!raw) throw new GoogleConfigError("GOOGLE_SERVICE_ACCOUNT_JSON_B64 is not set");
  let parsed: Partial<ServiceAccount>;
  try {
    parsed = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw.replace(/\s+/g, ""), "base64").toString("utf8"));
  } catch {
    throw new GoogleConfigError(
      `GOOGLE_SERVICE_ACCOUNT_JSON_B64 is not base64-encoded JSON (the value is ${raw.length} characters${raw.startsWith("ey") ? "" : " and does not start with \"ey\" as it should"}). ` +
      "Paste it again: base64 -i <key>.json | tr -d '\\n' | pbcopy");
  }
  if (!parsed.client_email || !parsed.private_key?.includes("PRIVATE KEY")) {
    throw new GoogleConfigError("The service account JSON has no client_email/private_key");
  }
  return { client_email: parsed.client_email, private_key: parsed.private_key, token_uri: parsed.token_uri };
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** Builds the signed JWT assertion exchanged for an access token. */
export function signAssertion(sa: ServiceAccount, scope: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email, scope, aud: sa.token_uri ?? "https://oauth2.googleapis.com/token",
    iat: nowSeconds, exp: nowSeconds + 3600,
  }));
  const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(sa.private_key);
  return `${header}.${claims}.${b64url(signature)}`;
}

export type FetchLike = typeof fetch;

/** Returns a function that yields a valid access token for the scope, refreshing a minute before expiry. */
export function tokenProvider(sa: ServiceAccount, scope: string, fetchImpl: FetchLike = fetch) {
  let cached: { token: string; expiresAt: number } | null = null;
  return async (): Promise<string> => {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    const res = await fetchImpl(sa.token_uri ?? "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signAssertion(sa, scope) }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      throw new Error(`Google token request failed (${res.status}): ${body.error_description ?? body.error ?? "no access token"}`);
    }
    cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return cached.token;
  };
}

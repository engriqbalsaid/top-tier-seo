// Keeps the web app awake while a job runs inside it. Hostinger's Node.js hosting stops an app that has had no
// requests for a few minutes, which killed in-app jobs about 5 minutes after the request that started them. While a
// job runs, the app requests its own public health page once a minute (through the public address, so the hosting
// sees traffic). The page reveals nothing; failures are ignored.

export const KEEP_ALIVE_MS = 60_000;

/** The public health URL: APP_URL when set, otherwise the address the starting request came to. Null when unknown or not http(s). */
export function healthUrl(appUrl: string | undefined, headers: { get(name: string): string | null } | null): string | null {
  const fromEnv = appUrl?.trim();
  let base: string | null = null;
  if (fromEnv) base = fromEnv;
  else if (headers) {
    const host = (headers.get("x-forwarded-host") ?? headers.get("host"))?.split(",")[0].trim();
    const proto = (headers.get("x-forwarded-proto") ?? "https").split(",")[0].trim();
    if (host) base = `${proto}://${host}`;
  }
  if (!base) return null;
  try {
    const u = new URL("/api/health", base);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/** Requests `url` every `intervalMs` until the returned stop function is called. */
export function startKeepAlive(url: string, o: { fetchImpl?: typeof fetch; intervalMs?: number; onError?: (message: string) => void } = {}): () => void {
  const fetchImpl = o.fetchImpl ?? fetch;
  let reported = false;
  const ping = async () => {
    try {
      const res = await fetchImpl(url, { headers: { "cache-control": "no-cache", "user-agent": "TopTierSEO-KeepAlive/1.0" }, signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel();
    } catch (e) {
      if (!reported) { reported = true; o.onError?.((e as Error).message); }
    }
  };
  const timer = setInterval(() => { void ping(); }, o.intervalMs ?? KEEP_ALIVE_MS);
  return () => clearInterval(timer);
}

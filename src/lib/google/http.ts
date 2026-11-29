import type { FetchLike } from "./auth";

export class GoogleApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
});

export interface GoogleRequest {
  url: string;
  token: () => Promise<string>;
  body?: unknown;
  method?: "GET" | "POST" | "PUT";
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  retries?: number;
  onRequest?: () => void;
}

/**
 * JSON request to a Google API with retries on rate limits (429) and server errors (5xx), using
 * exponential backoff. Other errors (400 bad request, 403 no access, 404) fail at once with Google's message.
 */
export async function googleJson<T>(r: GoogleRequest): Promise<T> {
  const fetchImpl = r.fetchImpl ?? fetch;
  const retries = r.retries ?? 4;
  for (let attempt = 0; ; attempt++) {
    r.onRequest?.();
    const timeout = AbortSignal.timeout(60_000);
    const res = await fetchImpl(r.url, {
      method: r.method ?? (r.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${await r.token()}`, "content-type": "application/json" },
      body: r.body === undefined ? undefined : JSON.stringify(r.body),
      signal: r.signal ? AbortSignal.any([r.signal, timeout]) : timeout,
    });
    if (res.ok) {
      const text = await res.text(); // some calls (e.g. sitemaps.submit) answer 204 with no body
      return (text ? JSON.parse(text) : undefined) as T;
    }
    const text = await res.text().catch(() => "");
    let message = text.slice(0, 300);
    try { message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message; } catch { /* not JSON */ }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(Math.min(2 ** attempt * 1000, 30_000) + Math.floor(Math.random() * 250), r.signal);
      continue;
    }
    throw new GoogleApiError(res.status, `Google API ${res.status}: ${message}`);
  }
}

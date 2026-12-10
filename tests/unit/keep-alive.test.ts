import { afterEach, describe, expect, it, vi } from "vitest";
import { healthUrl, startKeepAlive } from "@/lib/keep-alive";

const h = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });

describe("keep-alive while a job runs in the web app", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("uses APP_URL, else the address the request came to", () => {
    expect(healthUrl("https://seo.toptiertechservices.com", h({ host: "other.example" }))).toBe("https://seo.toptiertechservices.com/api/health");
    expect(healthUrl("https://seo.toptiertechservices.com/", null)).toBe("https://seo.toptiertechservices.com/api/health");
    expect(healthUrl(undefined, h({ host: "seo.toptiertechservices.com", "x-forwarded-proto": "https" }))).toBe("https://seo.toptiertechservices.com/api/health");
    expect(healthUrl("", h({ "x-forwarded-host": "seo.toptiertechservices.com, proxy", host: "127.0.0.1:3000", "x-forwarded-proto": "https,http" })))
      .toBe("https://seo.toptiertechservices.com/api/health");
    expect(healthUrl(undefined, h({ host: "localhost:3000", "x-forwarded-proto": "http" }))).toBe("http://localhost:3000/api/health");
    expect(healthUrl(undefined, null)).toBeNull();
    expect(healthUrl(undefined, h({}))).toBeNull();
    expect(healthUrl("ftp://x.ae", null)).toBeNull();
  });

  it("requests the page once a minute until stopped, and reports a failure once", async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    let fail = false;
    const fetchImpl = (async (u: string) => { urls.push(u); if (fail) throw new Error("ECONNRESET"); return new Response("{}"); }) as unknown as typeof fetch;
    const errors: string[] = [];
    const stop = startKeepAlive("https://seo.toptiertechservices.com/api/health", { fetchImpl, onError: (m) => errors.push(m) });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(urls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(urls).toEqual(["https://seo.toptiertechservices.com/api/health", "https://seo.toptiertechservices.com/api/health"]);
    fail = true;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(errors).toEqual(["ECONNRESET"]);
    stop();
    const n = urls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(urls).toHaveLength(n);
  });
});

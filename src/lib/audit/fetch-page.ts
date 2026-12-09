import type { FetchInfo } from "./analyze";

const USER_AGENT = "TopTierSEO-Audit/1.0 (+https://seo.toptiertechservices.com)";
const MAX_BYTES = 2 * 1024 * 1024;
const bare = (h: string) => h.toLowerCase().replace(/^www\./, "");

/**
 * Fetches a page of our own site. Redirects are followed by hand (at most 5) and only while they stay on the
 * site's host; a redirect elsewhere is reported, not followed. The body is capped at 2 MB.
 */
export async function fetchOwnPage(url: string, siteHost: string, o: { fetchImpl: typeof fetch; signal: AbortSignal; timeoutMs?: number }):
  Promise<{ info: FetchInfo; html: string | null }> {
  const chain: string[] = [];
  const statuses: number[] = [];
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(current);
    if (bare(u.hostname) !== bare(siteHost) || !/^https?:$/.test(u.protocol)) {
      return { info: { status: 0, finalUrl: current, redirectChain: chain, redirectStatuses: statuses, responseMs: 0, bytes: 0, xRobotsTag: null, offsiteRedirect: current }, html: null };
    }
    const started = Date.now();
    const res = await o.fetchImpl(u, {
      redirect: "manual",
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "accept-language": "en,ar;q=0.8" },
      signal: AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs ?? 25_000)]),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      chain.push(current);
      statuses.push(res.status);
      current = new URL(res.headers.get("location")!, current).href;
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const responseMs = Date.now() - started;
    const isHtml = (res.headers.get("content-type") ?? "").includes("html");
    return {
      info: { status: res.status, finalUrl: current, redirectChain: chain, redirectStatuses: statuses, responseMs, bytes: buf.length, xRobotsTag: res.headers.get("x-robots-tag"), offsiteRedirect: null },
      html: isHtml && res.status < 400 ? buf.subarray(0, MAX_BYTES).toString("utf8") : null,
    };
  }
  throw new Error(`Too many redirects starting at ${url}`);
}

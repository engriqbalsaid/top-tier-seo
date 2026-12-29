import { describe, expect, it } from "vitest";
import { oldUrlRedirectsHere } from "@/lib/runner/jobs/index-inspection";

const SITE = "https://www.toptiertechservices.com";
const PAGE = `${SITE}/services/fridge-freezer-repair-dubai`;
const OLD = `${SITE}/services/appliance-repair-dubai/fridge-freezer-repair`;
const AR_PAGE = `${SITE}${encodeURI("/ar/مكافحة-القوارض/خدمات")}`;
const AR_OLD = `${SITE}${encodeURI("/ar/مكافحة-الحشرات/مكافحة-القوارض/خدمات")}`;

/** A fetch that answers each URL with the given status and Location, and records what was asked. */
function fakeFetch(routes: Record<string, [number, string?]>) {
  const asked: { url: string; redirect?: RequestRedirect }[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, redirect: init?.redirect });
    const [status, location] = routes[url] ?? [404];
    return new Response(null, { status, headers: location ? { location } : {} });
  }) as typeof globalThis.fetch;
  return { ctx: { fetch, signal: new AbortController().signal }, asked };
}

describe("Google's chosen canonical is the page's own old URL", () => {
  it("is true when the old URL sends one permanent redirect straight to the page (English and Arabic)", async () => {
    const { ctx, asked } = fakeFetch({ [OLD]: [301, PAGE], [AR_OLD]: [308, encodeURI("/ar/مكافحة-القوارض/خدمات")] });
    expect(await oldUrlRedirectsHere(ctx, OLD, PAGE, SITE)).toBe(true);
    expect(await oldUrlRedirectsHere(ctx, AR_OLD, AR_PAGE, SITE)).toBe(true);   // relative Location
    expect(asked.every((a) => a.redirect === "manual")).toBe(true);
  });

  it("is false for another page, a temporary or chained redirect, an error, another website, or no chosen URL", async () => {
    const OTHER = `${SITE}/services/appliance-repair-dubai`;
    const { ctx, asked } = fakeFetch({
      [OTHER]: [200], [OLD]: [302, PAGE], [`${SITE}/old-2`]: [301, `${SITE}/old-3`], [`${SITE}/old-4`]: [500],
    });
    expect(await oldUrlRedirectsHere(ctx, OTHER, PAGE, SITE)).toBe(false);
    expect(await oldUrlRedirectsHere(ctx, OLD, PAGE, SITE)).toBe(false);
    expect(await oldUrlRedirectsHere(ctx, `${SITE}/old-2`, PAGE, SITE)).toBe(false);
    expect(await oldUrlRedirectsHere(ctx, `${SITE}/old-4`, PAGE, SITE)).toBe(false);
    expect(await oldUrlRedirectsHere(ctx, "https://example.com/fridge", PAGE, SITE)).toBe(false);
    expect(await oldUrlRedirectsHere(ctx, undefined, PAGE, SITE)).toBe(false);
    expect(await oldUrlRedirectsHere(ctx, `${PAGE}/`, PAGE, SITE)).toBe(false);   // Google chose the page itself
    expect(asked.map((a) => a.url)).not.toContain("https://example.com/fridge");
  });

  it("is false when the request fails", async () => {
    const ctx = { fetch: (async () => { throw new Error("timeout"); }) as typeof globalThis.fetch, signal: new AbortController().signal };
    expect(await oldUrlRedirectsHere(ctx, OLD, PAGE, SITE)).toBe(false);
  });
});

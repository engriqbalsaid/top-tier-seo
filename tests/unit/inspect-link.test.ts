import { describe, expect, it } from "vitest";
import { inspectUrl } from "@/lib/google/gsc";

describe("URL inspection", () => {
  it("keeps Search Console's own inspection link with the result", async () => {
    const link = "https://search.google.com/search-console/inspect?resource_id=sc-domain:toptiertechservices.com&id=AbC123xyz&utm_medium=link";
    const fetchImpl = (async () => new Response(JSON.stringify({ inspectionResult: { inspectionResultLink: link,
      indexStatusResult: { verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user" } } }), { status: 200 })) as unknown as typeof fetch;
    const r = await inspectUrl({ siteUrl: "sc-domain:toptiertechservices.com", token: async () => "t", fetchImpl }, "https://www.toptiertechservices.com/x");
    expect(r).toEqual({ verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user", inspectionResultLink: link });
  });
  it("works when Google sends no link", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ inspectionResult: { indexStatusResult: { verdict: "PASS" } } }), { status: 200 })) as unknown as typeof fetch;
    expect(await inspectUrl({ siteUrl: "x", token: async () => "t", fetchImpl }, "https://x/y")).toEqual({ verdict: "PASS" });
  });
});

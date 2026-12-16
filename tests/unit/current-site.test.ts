import { beforeEach, describe, expect, it, vi } from "vitest";

let cookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (name === "site" && cookie !== undefined ? { value: cookie } : undefined) }) }));

const TOP = "00000000-0000-0000-0000-000000000001";

describe("current site", () => {
  beforeEach(() => { cookie = undefined; });

  it("is Top Tier without a site cookie", async () => {
    const { currentSiteId } = await import("@/lib/site");
    expect(await currentSiteId()).toBe(TOP);
  });

  it("is the site in the cookie", async () => {
    const { currentSiteId } = await import("@/lib/site");
    cookie = "00000000-0000-0000-0000-000000000003";
    expect(await currentSiteId()).toBe(cookie);
    cookie = "00000000-0000-0000-0000-00000000000A";
    expect(await currentSiteId()).toBe("00000000-0000-0000-0000-00000000000a");
  });

  it("ignores a malformed cookie", async () => {
    const { currentSiteId } = await import("@/lib/site");
    for (const bad of ["", "top-tier", "00000000-0000-0000-0000-000000000003; drop", "' or 1=1"]) {
      cookie = bad;
      expect(await currentSiteId()).toBe(TOP);
    }
  });
});

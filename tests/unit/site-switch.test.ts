// Switching website: the chosen site is saved in the cookie (the site ids are fixed, not random v4 UUIDs).
import { beforeEach, describe, expect, it, vi } from "vitest";

const set = vi.fn();
const redirect = vi.fn((to: string) => { throw new Error(`REDIRECT ${to}`); });
const SITES = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-000000000003"];
vi.mock("next/headers", () => ({ cookies: async () => ({ set }) }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => redirect(to) }));
vi.mock("@/lib/auth", () => ({ requireUser: async () => ({ profile: { role: "admin" } }) }));
vi.mock("@/lib/site", () => ({ SITE_COOKIE: "site", listSites: async () => SITES.map((id) => ({ id })) }));

const { switchSite } = await import("@/app/actions/site");
const form = (site: string, from = "/content/abc") => { const f = new FormData(); f.set("site", site); f.set("from", from); return f; };

describe("switching website", () => {
  beforeEach(() => { set.mockClear(); redirect.mockClear(); });

  it.each(SITES)("saves %s and returns to the same section", async (id) => {
    await expect(switchSite(form(id))).rejects.toThrow("REDIRECT /content");
    expect(set).toHaveBeenCalledWith("site", id, expect.objectContaining({ httpOnly: true, path: "/" }));
  });

  it("ignores an unknown or malformed site", async () => {
    await expect(switchSite(form("00000000-0000-0000-0000-000000000009"))).rejects.toThrow("REDIRECT /");
    await expect(switchSite(form("not-a-site"))).rejects.toThrow("REDIRECT /");
    expect(set).not.toHaveBeenCalled();
  });
});

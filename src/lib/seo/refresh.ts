// What each Optimisation page's Refresh button re-checks (shared by the button, its status line and the server action).
export const REFRESH_MODULES = {
  content: { tasks: ["technical_audit"], what: "pages with a live change, then the biggest content opportunities" },
  opportunities: { tasks: ["technical_audit", "gsc_sync"], what: "pages with a live change, then the pages of open SEO opportunities, and Search Console data" },
  links: { tasks: ["technical_audit"], what: "pages that got new links, then refreshes link suggestions" },
  cannibalization: { tasks: ["technical_audit", "gsc_sync"], what: "the pages of fixed queries, and Search Console data" },
  technical: { tasks: ["technical_audit"], what: "pages with open issues and pages with a live change" },
  indexing: { tasks: ["index_inspection"], what: "pages Google has not indexed, then the sitemap" },
  ai: { tasks: ["ai_visibility"], what: "AI readiness (robots.txt, llms.txt, structured data); no questions are asked, so it costs nothing" },
} as const;
export type RefreshModule = keyof typeof REFRESH_MODULES;
export const isRefreshModule = (m: unknown): m is RefreshModule => typeof m === "string" && Object.hasOwn(REFRESH_MODULES, m);

/** Pages re-checked per click on top of the prioritised ones, to keep a refresh to a few minutes. */
export const REFRESH_EXTRA_PAGES = 20;
export const REFRESH_MAX_PAGES = 150;

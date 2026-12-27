// The dashboard's modules, in navigation order. `phase` is the delivery phase from docs/PLAN.md;
// a module whose phase is later than CURRENT_PHASE shows a "coming in phase N" page.

export const CURRENT_PHASE = 7;

export type ModuleGroup = "Overview" | "Performance" | "Optimisation" | "Authority" | "Workflow" | "Admin";

export interface ModuleDef {
  slug: string;          // URL segment ("" = home)
  label: string;
  group: ModuleGroup;
  phase: number;
  description: string;
}

export const MODULES: ModuleDef[] = [
  { slug: "", label: "Executive dashboard", group: "Overview", phase: 1, description: "Key SEO numbers, trends, alerts and pending approvals at a glance." },
  { slug: "assistant", label: "AI SEO assistant", group: "Overview", phase: 5, description: "Ask Claude about your SEO data. It can draft recommendations and changes, never publish them." },
  { slug: "opportunities", label: "SEO opportunities", group: "Overview", phase: 3, description: "Queries you already appear for, grouped by how far they are from winning clicks (A–D), with the next step for each." },
  { slug: "search-console", label: "Search Console", group: "Performance", phase: 2, description: "Clicks, impressions, CTR and positions by page, query, device and language (EN/AR)." },
  { slug: "analytics", label: "Analytics", group: "Performance", phase: 2, description: "Organic landing pages, engagement and leads (quote form, WhatsApp, calls) from GA4." },
  { slug: "keywords", label: "Keywords & rankings", group: "Performance", phase: 3, description: "Keyword research, volume, difficulty and daily Dubai rankings for tracked keywords." },
  { slug: "content", label: "Content optimisation", group: "Optimisation", phase: 4, description: "Page scores and English + Arabic improvement drafts for titles, meta, headings and FAQs." },
  { slug: "page-check", label: "Page check", group: "Optimisation", phase: 4, description: "Paste a link: the live page is scored now, with what to change." },
  { slug: "internal-links", label: "Internal linking", group: "Optimisation", phase: 4, description: "Orphan and weakly linked pages, with suggested links and anchors." },
  { slug: "cannibalization", label: "Cannibalization", group: "Optimisation", phase: 3, description: "Queries where several of your pages compete with each other." },
  { slug: "technical", label: "Technical audit", group: "Optimisation", phase: 4, description: "Status codes, redirects, canonicals, hreflang, schema, Core Web Vitals and more." },
  { slug: "indexing", label: "Sitemap & indexing", group: "Optimisation", phase: 2, description: "Sitemap coverage and Google index status for every page." },
  { slug: "ai-search", label: "AI search visibility", group: "Optimisation", phase: 7, description: "How AI assistants answer questions about your services, and whether they cite you." },
  { slug: "backlinks", label: "Backlinks", group: "Authority", phase: 3, description: "Domain Authority, linking domains, new and lost links, and link opportunities (Moz)." },
  { slug: "local-seo", label: "Local SEO", group: "Authority", phase: 7, description: "Google Business Profile calls, directions, reviews and posts, and NAP consistency across UAE directories." },
  { slug: "competitors", label: "Competitors", group: "Authority", phase: 3, description: "Competitor authority, keyword overlap and content gaps." },
  { slug: "approvals", label: "Approval center", group: "Workflow", phase: 6, description: "Review and approve changes before they become a pull request on the website." },
  { slug: "reports", label: "Reports", group: "Workflow", phase: 5, description: "Daily and weekly SEO reports, emailed and archived." },
  { slug: "activity", label: "Activity log", group: "Admin", phase: 1, description: "Every action by people, the AI and scheduled jobs." },
  { slug: "settings", label: "Settings", group: "Admin", phase: 1, description: "Site configuration, integrations, scheduled jobs, users and roles." },
];

export const GROUPS: ModuleGroup[] = ["Overview", "Performance", "Optimisation", "Authority", "Workflow", "Admin"];

export function findModule(slug: string): ModuleDef | undefined {
  return MODULES.find((m) => m.slug === slug);
}

export function hrefFor(m: ModuleDef): string {
  return m.slug ? `/${m.slug}` : "/";
}

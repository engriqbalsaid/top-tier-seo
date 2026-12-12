import { placementFor, type Placement, type PlacementType } from "./link-placement";

/** A row of competitor_link_opportunities(): one page linking to one competitor. */
export interface LinkPageRow {
  source_domain: string; source_url: string; source_title: string | null; target_url: string | null; competitor: string;
  anchor_text: string | null; nofollow: boolean; domain_authority: number | string | null; page_authority: number | string | null;
  spam_score: number | string | null; first_seen: string | null; last_seen: string | null; fetched_on: string;
  competitors_on_site: number; status: string; notes: string | null;
}

export interface LinkSite {
  domain: string; domain_authority: number | null; competitors_on_site: number; status: string; notes: string | null;
  competitors: string[]; follow: boolean; placement: Placement; pages: (LinkPageRow & { placement: Placement })[];
}

const num = (v: number | string | null) => (v == null || v === "" ? null : Number(v));

/** Pages grouped by linking site, in the order the database returns them (to do first, most competitors, strongest). */
export function groupSites(rows: LinkPageRow[]): LinkSite[] {
  const by = new Map<string, LinkSite>();
  for (const r of rows) {
    const placement = placementFor(r.source_domain, r.source_url, r.source_title, r.competitor);
    let s = by.get(r.source_domain);
    if (!s) {
      s = { domain: r.source_domain, domain_authority: num(r.domain_authority), competitors_on_site: r.competitors_on_site, status: r.status, notes: r.notes,
        competitors: [], follow: false, placement, pages: [] };
      by.set(r.source_domain, s);
    }
    const da = num(r.domain_authority);
    if (da != null && (s.domain_authority == null || da > s.domain_authority)) s.domain_authority = da;
    if (!s.competitors.includes(r.competitor)) s.competitors.push(r.competitor);
    if (!r.nofollow) s.follow = true;
    s.pages.push({ ...r, placement });
  }
  return [...by.values()];
}

export const FOLLOW_FILTERS = [{ key: "all", label: "All links" }, { key: "follow", label: "Followed only" }] as const;
export const SITE_STATUSES = [
  { key: "open", label: "To do" }, { key: "contacting", label: "Contacting" }, { key: "won", label: "Won" }, { key: "rejected", label: "Not suitable" }, { key: "all", label: "All" },
] as const;
export type StatusFilter = (typeof SITE_STATUSES)[number]["key"];

export interface SiteFilters { type: PlacementType | "all"; follow: "all" | "follow"; competitor: string; status: StatusFilter; site: string }

export function filterSites(sites: LinkSite[], f: SiteFilters): LinkSite[] {
  return sites.filter((s) => (!f.site || s.domain === f.site)
    && (f.type === "all" || s.placement.type === f.type)
    && (f.follow === "all" || s.follow)
    && (!f.competitor || s.competitors.includes(f.competitor))
    // a site picked by name is shown whatever its status
    && (f.site !== "" || f.status === "all" || (f.status === "open" ? s.status === "new" : s.status === f.status)));
}

export function siteTotals(sites: LinkSite[]) {
  return {
    sites: sites.length,
    pages: sites.reduce((n, s) => n + s.pages.length, 0),
    todo: sites.filter((s) => s.status === "new").length,
    follow: sites.filter((s) => s.follow).length,
    shared: sites.filter((s) => s.competitors_on_site >= 2).length,
    won: sites.filter((s) => s.status === "won").length,
  };
}

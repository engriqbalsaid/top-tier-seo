// Duplicate-pattern clusters: a live page plus every old URL Google still shows that ends up on it, English and Arabic
// together. Pure functions (cluster building, the consolidation change, and the website file edits), unit-tested; the
// data comes from the url_cluster_pages RPC.

export interface ClusterIssue { code: string; severity: string; details?: Record<string, unknown> }
export interface ClusterMember {
  id: string; url: string; path: string; locale: string; target_id: string | null; checked_at: string | null;
  impressions: number; clicks: number; issues: ClusterIssue[]; inbound: number; linked_from: string[];
}
export interface ClusterTarget {
  id: string; url: string; path: string; locale: string; page_type: string; live: boolean; alternate_id: string | null;
  impressions: number; google_canonical: string | null; google_duplicate: boolean; near_duplicate: boolean;
}
export interface ClusterInput { members: ClusterMember[]; targets: ClusterTarget[] }

export interface MemberView extends ClusterMember { problems: string[] }
export interface Cluster {
  id: string;                     // the English destination page (or the only one)
  pages: ClusterTarget[];         // English first, then Arabic
  members: MemberView[];          // old URLs, most impressions first
  impressions: number;            // Search Console impressions still on the old URLs
  needsConsolidation: boolean;    // an old URL does not redirect cleanly, or the website still links to one
  notes: string[];                // Google's own view of the destination (canonical / duplicate), for context
}

/** Old-URL findings a consolidation fixes with a one-hop 301 (the URL already reaches the right page). */
const REDIRECT_FIX = new Set(["old_url_redirect_chain", "old_url_temporary_redirect"]);
/** Old-URL findings with no destination yet: someone has to choose the page. */
const NO_DESTINATION = new Set(["old_url_not_redirected", "old_url_error"]);

const PROBLEM_TEXT: Record<string, string> = {
  old_url_redirect_chain: "redirects through more than one hop",
  old_url_temporary_redirect: "uses a temporary redirect (302/307)",
  old_url_not_redirected: "still loads (HTTP 200) instead of redirecting",
  old_url_error: "returns an error",
};

function problemsOf(m: ClusterMember): string[] {
  const out = m.issues.filter((i) => PROBLEM_TEXT[i.code]).map((i) => {
    const status = Number(i.details?.status);
    if (i.code === "old_url_error" && status > 0) return `returns HTTP ${status}`;
    if (i.code === "old_url_error" && typeof i.details?.error === "string") return `could not be checked (${i.details.error})`;
    return PROBLEM_TEXT[i.code];
  });
  if (m.inbound > 0) out.push(`linked from ${m.inbound} page(s) on the website`);
  return out;
}

/** Where the old-URL check found an old URL ends up (decoded path), if it redirects. */
export function destinationOf(m: ClusterMember): string | null {
  const to = m.issues.map((i) => i.details?.to).find((x): x is string => typeof x === "string");
  if (!to) return null;
  try { const u = new URL(to); try { return decodeURI(u.pathname); } catch { return u.pathname; } } catch { return to; }
}

/**
 * Groups old URLs by the live page they end on, English and Arabic destinations together. Old URLs the check found
 * without a live destination (not redirected, an error, or landing on a page outside the sitemap) are returned as
 * `unassigned`; old URLs the check has not visited yet as `unchecked` (their destination is unknown, not missing).
 */
export function buildClusters(input: ClusterInput): { clusters: Cluster[]; unassigned: MemberView[]; unchecked: MemberView[] } {
  const targets = new Map(input.targets.map((t) => [t.id, t]));
  const clusterIdOf = (t: ClusterTarget) => (t.locale === "en" || !t.alternate_id || !targets.has(t.alternate_id) ? t.id : t.alternate_id);
  const byId = new Map<string, Cluster>();
  const unassigned: MemberView[] = [];
  const unchecked: MemberView[] = [];
  for (const m of input.members) {
    const view: MemberView = { ...m, problems: problemsOf(m) };
    const t = m.target_id ? targets.get(m.target_id) : undefined;
    if (!t || !t.live || m.issues.some((i) => NO_DESTINATION.has(i.code))) {
      if (!(m.impressions > 0) && !view.problems.length && !m.issues.some((i) => NO_DESTINATION.has(i.code))) continue;   // Google no longer shows it
      if (!m.checked_at && !m.issues.length) { unchecked.push(view); continue; }
      if (!m.issues.some((i) => NO_DESTINATION.has(i.code))) {
        const dest = destinationOf(m);
        view.problems.unshift(dest ? `redirects to ${dest}, which is not a page in the sitemap` : "has no live destination");
      }
      unassigned.push(view);
      continue;
    }
    const id = clusterIdOf(t);
    let c = byId.get(id);
    if (!c) {
      const main = targets.get(id)!;
      const alt = main.alternate_id ? targets.get(main.alternate_id) : undefined;
      const pages = [main, ...(alt && alt.live ? [alt] : [])].sort((a, b) => (a.locale === "en" ? -1 : 1) - (b.locale === "en" ? -1 : 1));
      c = { id, pages, members: [], impressions: 0, needsConsolidation: false, notes: [] };
      for (const p of pages) {
        if (p.google_duplicate) c.notes.push(`Google ${p.google_canonical ? `picks ${p.google_canonical} as canonical for` : "files as a duplicate"} ${p.path}`);
        if (p.near_duplicate) c.notes.push(`${p.path} is a near-duplicate of another page`);
      }
      byId.set(id, c);
    }
    c.members.push(view);
    c.impressions += Number(m.impressions) || 0;
    if (view.problems.length) c.needsConsolidation = true;
  }
  const clusters = [...byId.values()];
  for (const c of clusters) c.members.sort((a, b) => b.impressions - a.impressions || a.path.localeCompare(b.path));
  clusters.sort((a, b) => Number(b.needsConsolidation) - Number(a.needsConsolidation) || b.impressions - a.impressions || a.id.localeCompare(b.id));
  unassigned.sort((a, b) => b.impressions - a.impressions || a.path.localeCompare(b.path));
  unchecked.sort((a, b) => b.impressions - a.impressions || a.path.localeCompare(b.path));
  return { clusters, unassigned, unchecked };
}

/** Pages the automation leaves alone while their cluster needs consolidating (their impressions are still moving). */
export function pagesNeedingConsolidation(clusters: Cluster[]): Set<string> {
  return new Set(clusters.filter((c) => c.needsConsolidation).flatMap((c) => c.pages.map((p) => p.id)));
}

// ------------------------------------------------------------------ the consolidation change

export interface RedirectChange { type: "redirect"; page_id: string; locale: string; from_path: string; from_url: string; to_path: string; to_url: string; impressions: number }
export interface LinkUpdateChange { type: "link"; page_id: string; locale: string; from_path: string; to_path: string; linked_from: string[] }
export type ConsolidateChange = RedirectChange | LinkUpdateChange;

export const MAX_CHANGES = 10;   // change_requests.changes holds at most 10 entries

/**
 * The change for a cluster: a one-hop 301 for each old URL that reaches its page through a chain or a temporary
 * redirect, and a link update for each old URL the website still links to. Most impressions first; at most 10.
 */
export function consolidationChanges(c: Cluster): ConsolidateChange[] {
  const pageById = new Map(c.pages.map((p) => [p.id, p]));
  const out: ConsolidateChange[] = [];
  for (const m of c.members) {
    const t = pageById.get(m.target_id ?? "");
    if (!t) continue;
    if (m.issues.some((i) => REDIRECT_FIX.has(i.code))) {
      out.push({ type: "redirect", page_id: m.id, locale: m.locale, from_path: m.path, from_url: m.url, to_path: t.path, to_url: t.url, impressions: m.impressions });
    }
    if (m.inbound > 0) out.push({ type: "link", page_id: m.id, locale: m.locale, from_path: m.path, to_path: t.path, linked_from: m.linked_from });
  }
  return out.slice(0, MAX_CHANGES);
}

/** The change for one old URL without a destination: a 301 to the page a person chose (plus link updates). */
export function assignChanges(m: ClusterMember, target: { id: string; path: string; url: string; locale: string }): ConsolidateChange[] {
  const out: ConsolidateChange[] = [{ type: "redirect", page_id: m.id, locale: m.locale, from_path: m.path, from_url: m.url, to_path: target.path, to_url: target.url, impressions: m.impressions }];
  if (m.inbound > 0) out.push({ type: "link", page_id: m.id, locale: m.locale, from_path: m.path, to_path: target.path, linked_from: m.linked_from });
  return out;
}

/** Problems that block a consolidation change (shown in the Approval center and checked again before the pull request). */
export function consolidateProblems(changes: ConsolidateChange[]): string[] {
  const out: string[] = [];
  if (!changes.length) out.push("The change has no redirects or link updates.");
  const froms = new Set<string>();
  for (const c of changes) {
    if (!c.from_path.startsWith("/") || !c.to_path.startsWith("/")) out.push(`${c.from_path} → ${c.to_path}: paths must start with "/".`);
    if (c.from_path === c.to_path) out.push(`${c.from_path} cannot point to itself.`);
    if (c.from_path === "/" || c.from_path === "/ar") out.push("The home pages cannot be redirected.");
    if (/[?#]/.test(c.from_path)) out.push(`${c.from_path}: a redirect is for a path, without ? or #.`);
    if (c.type === "redirect") {
      if (froms.has(c.from_path)) out.push(`${c.from_path} is redirected twice.`);
      froms.add(c.from_path);
    }
  }
  return [...new Set(out)];
}

// ------------------------------------------------------------------ website file edits

export const PROXY_FILE = "src/proxy.ts";
const LEGACY_START = /const legacyPaths: Record<string, string> = \{\n/;

/**
 * Adds (or updates) entries in the website's `legacyPaths` map in src/proxy.ts. The website checks that map first, so
 * each old path gets a single 301 to its page. Paths are written decoded, as the map expects. Returns null when the
 * map is not found (the website changed: the pull request is not opened).
 */
export function addLegacyRedirects(source: string, redirects: { from: string; to: string }[]): string | null {
  const start = source.match(LEGACY_START);
  if (!start || start.index === undefined) return null;
  const bodyStart = start.index + start[0].length;
  const end = source.indexOf("\n};", bodyStart);
  if (end < 0) return null;
  let body = source.slice(bodyStart, end + 1);
  for (const r of redirects) {
    const key = JSON.stringify(r.from);
    const line = `  ${key}: ${JSON.stringify(r.to)},\n`;
    const existing = body.split("\n").findIndex((l) => l.trimStart().startsWith(`${key}:`));
    if (existing >= 0) {
      const lines = body.split("\n");
      lines[existing] = line.slice(0, -1);
      body = lines.join("\n");
    } else body += line;
  }
  return source.slice(0, bodyStart) + body + source.slice(end + 1);
}

/** Rewrites the website's link markup `[[text|/old]]` to `[[text|/new]]` (also `/old#part`). Returns the text and how many changed. */
export function replaceLinkTarget(text: string, from: string, to: string): { text: string; count: number } {
  let count = 0;
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const next = text.replace(new RegExp(`\\|${esc}(?=[\\]#])`, "g"), () => { count++; return `|${to}`; });
  return { text: next, count };
}

/** Plans the pull request's file edits from the files on main. */
export function planConsolidation(changes: ConsolidateChange[], proxySource: string, files: Record<string, string>) {
  const redirects = changes.filter((c): c is RedirectChange => c.type === "redirect");
  const writes: Record<string, string> = {};
  const skipped: { change: ConsolidateChange; problem: string }[] = [];
  if (redirects.length) {
    const next = addLegacyRedirects(proxySource, redirects.map((r) => ({ from: r.from_path, to: r.to_path })));
    if (next === null) return { error: `The legacyPaths map was not found in ${PROXY_FILE}.` } as const;
    if (next !== proxySource) writes[PROXY_FILE] = next;
  }
  const edited: Record<string, string> = {};
  const linkCounts = new Map<ConsolidateChange, number>();
  for (const c of changes.filter((x) => x.type === "link")) {
    let n = 0;
    for (const [path, original] of Object.entries(files)) {
      const r = replaceLinkTarget(edited[path] ?? original, c.from_path, c.to_path);
      if (r.count) { edited[path] = r.text; n += r.count; }
    }
    linkCounts.set(c, n);
    if (!n) skipped.push({ change: c, problem: "no [[text|link]] markup points there: the link is in a page template or component, so it needs changing by hand" });
  }
  Object.assign(writes, edited);
  return { writes, skipped, linkCounts } as const;
}

export function consolidatePullRequestText(cr: { id: string; title: string; reason: string }, changes: ConsolidateChange[],
  skipped: { change: ConsolidateChange; problem: string }[], appUrl?: string) {
  const redirects = changes.filter((c) => c.type === "redirect");
  const links = changes.filter((c) => c.type === "link" && !skipped.some((s) => s.change === c));
  const body = [
    "Consolidates old URLs that Google still shows onto their current page. Proposed in the Top Tier SEO dashboard and approved there.",
    cr.reason ? `\n**Why:** ${cr.reason}` : "",
    redirects.length ? `\n### One-hop 301 redirects (\`${PROXY_FILE}\`, \`legacyPaths\`)\n\n${redirects.map((r) => `- \`${r.from_path}\` → \`${r.to_path}\``).join("\n")}` : "",
    links.length ? `\n### Links updated to the current URL\n\n${links.map((l) => `- \`${l.from_path}\` → \`${l.to_path}\``).join("\n")}` : "",
    skipped.length ? `\n### Needs changing by hand\n\n${skipped.map((s) => `- \`${s.change.from_path}\` (linked from ${(s.change as LinkUpdateChange).linked_from?.join(", ") || "?"}): ${s.problem}`).join("\n")}` : "",
    "\nEnglish and Arabic URLs are handled together. After merging and deploying, run `npm run seo:redirect-test` against the live site: every old URL should return a single 301 to a 200 page.",
    appUrl ? `\n[Open in the dashboard](${appUrl.replace(/\/$/, "")}/approvals?cr=${cr.id})` : "",
  ].filter(Boolean).join("\n");
  return {
    branch: `seo/consolidate-${cr.id.slice(0, 8)}`,
    title: `SEO: ${cr.title}`.slice(0, 120),
    body,
    commitMessage: `SEO: ${cr.title}`.slice(0, 200),
  };
}

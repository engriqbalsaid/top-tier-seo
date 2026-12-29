import { META_ISSUE_CHECKS } from "./analyze";

/**
 * What a person can do about each technical-audit issue from the dashboard:
 *   meta     title / description: AI rewrite of that text, or edit by hand
 *   content  page text (thin, near-duplicate, Google picked another canonical): AI rewrite of the page copy
 *            (intro, sections, FAQs, title, description, H1), or edit by hand
 *   redirect old URLs still in Google: fixed with a 301 in the Duplicate URL clusters card
 *   none     nothing to fix on the site (an old URL that already redirects in one 301, or Google still choosing it)
 *   code     needs a change in the website code or hosting, not in a page's text: no edit form (this includes a
 *            missing H1: the website's H1 override only replaces an H1 the page already has)
 * Every edit becomes a change request in the Approval center; nothing reaches the website without approval.
 */
export type IssueFixKind = "meta" | "content" | "redirect" | "none" | "code";

/** Content checks the AI draft must fix for each issue it can rewrite (codes from content-checks.ts). */
const CONTENT_ISSUE_CHECKS: Record<string, string> = {
  thin_content: "thin_content",
  near_duplicate: "duplicate_content",
  google_canonical_other: "duplicate_content",
};

/** Issue → the content checks an AI draft for it must fix; only issues listed here can be fixed with AI. */
export const ISSUE_DRAFT_CHECKS: Record<string, string> = { ...META_ISSUE_CHECKS, ...CONTENT_ISSUE_CHECKS };

export function issueFixKind(code: string): IssueFixKind {
  if (Object.hasOwn(META_ISSUE_CHECKS, code)) return "meta";
  if (Object.hasOwn(CONTENT_ISSUE_CHECKS, code)) return "content";
  if (code === "old_url_impressions" || code === "google_prefers_old_url") return "none";
  if (code.startsWith("old_url_")) return "redirect";
  return "code";
}

/** Can people edit the affected pages of this issue from the audit page? */
export const issueEditable = (code: string) => ["meta", "content"].includes(issueFixKind(code));

/** What the edit buttons do, shown above the affected pages. */
export function issueFixHelp(code: string, aiReady: boolean): string {
  const ai = aiReady ? "Fix with AI writes a new version with Claude; " : "";
  switch (issueFixKind(code)) {
    case "meta": return `${ai}Edit by hand opens the form with the current title and description.`;
    case "content": return `${ai}Edit by hand opens the form with the page's title, description, H1, intro, extra sections and FAQs (page copy on service and sub-service pages only). Write facts specific to this page so it stops looking like a copy of another.`;
    case "redirect": return "Fix these with a 301 in Duplicate URL clusters below.";
    case "none": return "Nothing to change on the website.";
    default: return "This is fixed in the website code or hosting, not in a page's text, so there is no edit form here.";
  }
}

// Which unindexed pages are worth (re)submitting, and IndexNow. Pure functions: used by the index_submit job
// and by the Sitemap & indexing page, so both agree on what gets submitted and what needs a fix first.

export type IndexAction = "submit" | "fix";
export interface IndexAdvice { action: IndexAction; reason: string; advice: string }

// Google's coverage states (URL Inspection API) that a crawl request cannot solve: the page itself must change.
const FIX_RULES: [RegExp, string, string][] = [
  [/noindex/i, "Excluded by noindex", "Remove the noindex tag or X-Robots-Tag header, or take the page out of the sitemap if it should stay hidden."],
  [/robots\.txt/i, "Blocked by robots.txt", "Allow the URL in robots.txt; Google cannot crawl it."],
  [/redirect/i, "Page redirects", "List the final URL in the sitemap instead of the redirecting one."],
  [/soft 404/i, "Soft 404", "The page looks empty or like an error to Google: add real, specific content or return a 404."],
  [/not found|404/i, "Not found (404)", "Restore the page, redirect it, or remove it from the sitemap."],
  [/server error|5xx/i, "Server error", "The site returned an error when Google crawled: check hosting logs, then resubmit."],
  [/unauthori[sz]ed|forbidden|401|403/i, "Access blocked", "Google was refused access: remove the login/firewall rule for Googlebot."],
  [/duplicate|canonical/i, "Google chose another canonical", "Make the page clearly different, or point its canonical and internal links at the version you want indexed."],
];

/** Advice for a page that is not indexed, from Google's verdict and coverage state. */
export function classifyIndexState(coverage: string | null | undefined, verdict: string | null | undefined): IndexAdvice {
  const c = coverage ?? "";
  for (const [re, reason, advice] of FIX_RULES) if (re.test(c)) return { action: "fix", reason, advice };
  if (/crawled - currently not indexed/i.test(c)) {
    return { action: "submit", reason: "Crawled, not indexed", advice: "Google read the page but chose not to index it yet: strengthen its unique content and internal links. Resubmitted so it is re-crawled." };
  }
  if (/discovered - currently not indexed/i.test(c)) {
    return { action: "submit", reason: "Discovered, not crawled yet", advice: "Google knows the URL but has not crawled it: resubmitted; more internal links help it get crawled sooner." };
  }
  if (/unknown to google/i.test(c)) {
    return { action: "submit", reason: "Unknown to Google", advice: "Google has not seen this URL: resubmitted via the sitemap; link to it from related pages." };
  }
  return { action: "submit", reason: c || (verdict ? `Verdict ${verdict.toLowerCase()}` : "Not indexed"), advice: "Resubmitted for crawling." };
}

/** IndexNow keys are 8-128 characters of a-z, A-Z, 0-9 and dashes. */
export const validIndexNowKey = (key: string | undefined): key is string => !!key && /^[A-Za-z0-9-]{8,128}$/.test(key);

export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_BATCH = 10_000; // protocol maximum per request

/** Meaning of IndexNow response codes (https://www.indexnow.org/documentation). */
export function indexNowStatusMessage(status: number): string {
  switch (status) {
    case 200: return "Accepted";
    case 202: return "Accepted; the key is still being validated";
    case 400: return "Bad request";
    case 403: return "Key not valid: the key file was not found on the website or does not match INDEXNOW_KEY";
    case 422: return "URLs do not belong to the host, or the key does not match";
    case 429: return "Too many requests: try again later";
    default: return `HTTP ${status}`;
  }
}

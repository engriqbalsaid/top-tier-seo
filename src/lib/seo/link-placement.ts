/**
 * Where to post: for a page that links to a competitor, a guess at what kind of site it is (from its address and
 * title only; the page is not fetched) and how to get a link of your own there, with Google searches limited to that
 * site to find its "add your business", "write for us" or sign-up page. Guesses are labelled as such in the UI.
 */

export type PlacementType = "directory" | "review" | "article" | "forum" | "social" | "other";

export interface Placement {
  type: PlacementType;
  label: string;
  advice: string;
  /** Google searches limited to the site, most useful first */
  searches: { label: string; url: string }[];
}

export const PLACEMENT_TYPES: readonly { key: PlacementType; label: string }[] = [
  { key: "directory", label: "Directory / listing" },
  { key: "review", label: "Review site" },
  { key: "article", label: "Article / blog / news" },
  { key: "forum", label: "Forum / Q&A" },
  { key: "social", label: "Social profile" },
  { key: "other", label: "Other" },
];

const LABEL = Object.fromEntries(PLACEMENT_TYPES.map((t) => [t.key, t.label])) as Record<PlacementType, string>;

const SOCIAL = ["facebook.com", "instagram.com", "linkedin.com", "x.com", "twitter.com", "youtube.com", "tiktok.com", "pinterest.com", "snapchat.com", "threads.net"];
const REVIEW = ["trustpilot.com", "yelp.com", "tripadvisor.com", "sitejabber.com", "reviews.io", "birdeye.com", "provenexpert.com"];
const FORUM = ["reddit.com", "quora.com", "expatwoman.com", "stackexchange.com"];
const DIRECTORY = ["yellowpages", "connect.ae", "2gis.", "foursquare.com", "hotfrog", "cylex", "yelu.", "brownbook", "servicemarket.com", "dubizzle.com",
  "justdial", "bing.com", "apple.com", "dubaichamber", "dubaichambers", "uaeplusplus", "uaecontact", "infoisinfo", "tupalo", "mapquest", "manta.com", "bizdb"];
const ARTICLE = ["medium.com", "gulfnews.com", "khaleejtimes.com", "thenationalnews.com", "timeoutdubai.com", "whatson.ae", "zawya.com", "arabianbusiness.com",
  "blogspot.", "wordpress.com", "substack.com", "tumblr.com", "linkedin.com/pulse"];

const has = (s: string, list: string[]) => list.some((x) => s.includes(x));
const re = (s: string, r: RegExp) => r.test(s);

/** The kind of site, guessed from the linking page's domain, address and title. */
export function placementType(domain: string, url: string, title: string | null): PlacementType {
  const d = domain.toLowerCase();
  const u = url.toLowerCase();
  const t = (title ?? "").toLowerCase();
  if (u.includes("linkedin.com/pulse")) return "article";
  if (SOCIAL.some((s) => d === s || d.endsWith(`.${s}`))) return "social";
  if (has(d, REVIEW) || re(u, /\/(reviews?|review-)\b/) || (re(t, /\breviews?\b/) && re(t, /\b(rated|rating|customer|read)\b/))) return "review";
  if (has(d, FORUM) || re(d, /^(forum|forums|community|answers)\./) || re(u, /\/(forum|forums|community|threads?|topic|questions?|discussion)s?[/.-]/)) return "forum";
  if (has(d, DIRECTORY) || re(d, /(directory|listing|business|companies|yellow|pages|local|finder)/)
    || re(u, /\/(company|companies|business|biz|listing|listings|directory|profile|place|places|vendor|supplier)s?[/.-]/)
    || re(t, /\b(directory|listing|contact (details|number)|phone number|address and phone|business profile)\b/)) return "directory";
  if (has(d, ARTICLE) || re(d, /(blog|news|magazine|mag\.|journal|times|post)/)
    || re(u, /\/(blog|news|article|articles|post|posts|story|stories|insights|guide|guides|tips|20\d\d)[/.-]/)
    || re(t, /\b(best|top \d+|top ten|guide|how to|tips|vs\.?|review of|list of)\b/)) return "article";
  return "other";
}

const google = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

/** The competitor's name as people write it: the domain without its ending ("justlife.com" → "justlife"). */
export const brandOf = (competitorDomain: string) => competitorDomain.toLowerCase().replace(/^www\./, "").split(".")[0];

/**
 * The kind of site and how to get a link there, with site-limited Google searches. With the competitor's domain,
 * a search for the other pages of the site that mention the competitor is added (often more places to be listed).
 */
export function placementFor(domain: string, url: string, title: string | null, competitorDomain?: string): Placement {
  const p = placementBase(domain, url, title);
  const brand = competitorDomain ? brandOf(competitorDomain) : "";
  if (brand.length >= 3 && p.type !== "social") p.searches.push({ label: `Other pages mentioning ${brand}`, url: google(`site:${domain} "${brand}"`) });
  return p;
}

function placementBase(domain: string, url: string, title: string | null): Placement {
  const type = placementType(domain, url, title);
  const site = `site:${domain}`;
  const contact = { label: "Contact page", url: google(`${site} contact OR "contact us"`) };
  switch (type) {
    case "directory":
      return { type, label: LABEL[type], searches: [
        { label: "Add your business", url: google(`${site} "add business" OR "add listing" OR "list your business" OR "submit" OR "register"`) },
        { label: "Claim a listing", url: google(`${site} "claim" OR "is this your business"`) }, contact],
        advice: "List your business here with the same name, address and phone as your Google Business Profile, in the same category as the competitor, and link to the matching service page." };
    case "review":
      return { type, label: LABEL[type], searches: [
        { label: "Add or claim your business", url: google(`${site} "add a business" OR "claim" OR "for business"`) }, contact],
        advice: "Create or claim your business profile and ask happy customers to review you there. Never buy or write reviews yourself." };
    case "article":
      return { type, label: LABEL[type], searches: [
        { label: "Write for us / guest post", url: google(`${site} "write for us" OR "guest post" OR "contribute" OR "submit an article"`) },
        { label: "Advertise / sponsored", url: google(`${site} advertise OR "sponsored post" OR "media kit"`) }, contact],
        advice: "Ask the editor to add you to this article (it already mentions a competitor), or offer a useful article of your own. A paid or sponsored link should be marked sponsored or nofollow." };
    case "forum":
      return { type, label: LABEL[type], searches: [
        { label: "Sign up", url: google(`${site} register OR "sign up" OR "join"`) }],
        advice: "Join and answer questions helpfully under your own name. Mention your service only where it really answers the question; links in forum posts are usually nofollow, the value is visits and trust." };
    case "social":
      return { type, label: LABEL[type], searches: [],
        advice: "Make sure your own company profile on this network is complete, with the website link, and post regularly. These links are nofollow but help people find and trust you." };
    default:
      return { type, label: LABEL[type], searches: [
        { label: "Partner / advertise", url: google(`${site} partner OR advertise OR "work with us" OR sponsor`) }, contact],
        advice: "Open the page to see why it links to the competitor (a partner, supplier or event page, for example) and ask the site owner whether you can be added in the same way." };
  }
}

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { COMPANY_ID } from "@/lib/constants";
import { canonicalNap, findNapInText, napStatus, type NapFound } from "@/lib/seo/nap";
import type { TaskContext, TaskHandler } from "../tasks";
import { numParam } from "./common";

export type Lookup = (host: string) => Promise<string[]>;
const defaultLookup: Lookup = async (h) => (await dnsLookup(h, { all: true })).map((a) => a.address);

/** True for loopback, private, link-local, CGNAT and other non-public addresses (IPv4 and IPv6). */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb");
}

export class FetchRefused extends Error {}

/**
 * Fetches a directory listing page (an address an editor typed in): https only, public hosts only (checked again
 * on every redirect), at most 3 redirects, 20 s and 2 MB.
 */
export async function fetchListing(url: string, ctx: Pick<TaskContext, "fetch" | "signal">, lookup: Lookup): Promise<{ status: number; html: string }> {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    let u: URL;
    try { u = new URL(current); } catch { throw new FetchRefused("not a valid address"); }
    if (u.protocol !== "https:") throw new FetchRefused("only https addresses are checked");
    const hostname = u.hostname.replace(/^\[|\]$/g, "");
    if (hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".internal")) throw new FetchRefused("not a public address");
    const ips = isIP(hostname) ? [hostname] : await lookup(hostname).catch(() => { throw new FetchRefused("the address does not resolve"); });
    if (!ips.length || ips.some(isPrivateAddress)) throw new FetchRefused("not a public address");
    const res = await ctx.fetch(u.toString(), {
      redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; TopTierSEO-NAPCheck/1.0)", accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, u).toString();
      continue;
    }
    const reader = res.body?.getReader();
    let html = "", size = 0;
    if (reader) {
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        html += dec.decode(value, { stream: true });
        if (size > 2_000_000) { await reader.cancel(); break; }
      }
    }
    return { status: res.status, html };
  }
  throw new FetchRefused("too many redirects");
}

interface Citation { id: string; name: string; listing_url: string | null; status: string }

export function makeNapCheck(lookup: Lookup = defaultLookup): TaskHandler {
  return async (ctx) => {
    const [{ data: settings, error: sErr }, { data: gbp }, { data: list, error: cErr }] = await Promise.all([
      ctx.db.from("seo_settings").select("business_name, business_phone, business_address").eq("company_id", COMPANY_ID).maybeSingle(),
      ctx.db.from("gbp_profile").select("title, primary_phone, address").maybeSingle(),
      ctx.db.from("citation_sources").select("id, name, listing_url, status").not("listing_url", "is", null).neq("status", "not_suitable")
        .order("nap_checked_at", { ascending: true, nullsFirst: true }).limit(numParam(ctx.params, "max_listings", 40, 1, 200)),
    ]);
    if (sErr) throw new Error(`Could not read settings: ${sErr.message}`);
    if (cErr) throw new Error(`Could not read citations: ${cErr.message}`);
    const nap = canonicalNap(settings, gbp);
    if (!nap.name && !nap.phone) {
      return { status: "skipped", summary: "Set the business name and phone in Settings (or connect the Business Profile) to check listings" };
    }
    const counts = { checked: 0, match: 0, partial: 0, not_found: 0, blocked: 0, unreachable: 0 };
    for (const c of (list ?? []) as Citation[]) {
      if (ctx.signal.aborted) break;
      let status: "match" | "partial" | "not_found" | "blocked" | "unreachable", found: NapFound | null = null, error: string | null = null;
      try {
        const r = await fetchListing(c.listing_url!, ctx, lookup);
        if (r.status === 401 || r.status === 403 || r.status === 429) { status = "blocked"; error = `the directory refused automated access (HTTP ${r.status})`; }
        else if (r.status >= 400) { status = "unreachable"; error = `HTTP ${r.status}`; }
        else {
          found = findNapInText(nap, r.html);
          status = napStatus(found) ?? "not_found";
          if (status === "not_found" && r.html.length < 5000) error = "the page has almost no text: it may need JavaScript, so check it by hand";
        }
      } catch (e) {
        if (ctx.signal.aborted) break;
        status = "unreachable";
        error = e instanceof FetchRefused ? e.message : `could not load the page (${(e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message.slice(0, 120)})`;
      }
      counts.checked++; counts[status]++;
      if (!ctx.dryRun) {
        const { error: dbErr } = await ctx.db.rpc("record_nap_check", { p_id: c.id, p_status: status, p_found: found, p_error: error });
        if (dbErr) throw new Error(`record_nap_check failed: ${dbErr.message}`);
      }
      ctx.log("nap_checked", { citation: c.name, status });
    }
    return {
      status: ctx.signal.aborted ? "partial" : "succeeded", counts,
      summary: `Checked ${counts.checked} listing(s): ${counts.match} match, ${counts.partial} partly, ${counts.not_found} not found, ${counts.blocked + counts.unreachable} could not be read`,
    };
  };
}

export const napCheck = makeNapCheck();

import {
  FIREHOSE_BASE, PORTAL_TAP_NAME, SseParser, listOf, mentionFromUpdate, mentionRule, ruleTag, siteIdOfTag,
  type FirehoseUpdate, type MentionRow, type MentionSite,
} from "@/lib/seo/brand-mentions";
import type { TaskContext, TaskHandler } from "../tasks";
import { recordUsage } from "./common";

const USER_AGENT = "TopTierSEO-Dashboard/1.0 (+https://seo.toptiertechservices.com)";
const STREAM_TIMEOUT_S = 90;      // per connection (Firehose allows 1–300 s); the backlog arrives first
const STREAM_LIMIT = 500;         // matches per connection (Firehose allows up to 10,000)
const MAX_CONNECTIONS = 4;
/** The one website the job runs under; it checks every website (one tap, one rule per website). */
export const MENTIONS_SITE_ID = "00000000-0000-0000-0000-000000000001";        // reconnect while a connection ended on the limit (Firehose allows 30 a minute)

type Fetcher = Pick<TaskContext, "fetch" | "signal">;
interface FirehoseRule { id?: string | number; value?: string; tag?: string }

class FirehoseError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** One JSON call to the Firehose API. The token is only ever sent in the Authorization header, never logged. */
async function call<T>(ctx: Fetcher, token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await ctx.fetch(`${FIREHOSE_BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": USER_AGENT,
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const o = (json ?? {}) as Record<string, unknown>;
    const detail = String(o.message ?? o.error ?? (text.slice(0, 200) || res.statusText));
    throw new FirehoseError(res.status, `Firehose ${method} ${path} returned HTTP ${res.status}: ${detail}`);
  }
  return json as T;
}

/**
 * The tap token to stream with. FIREHOSE_API_KEY may be a tap token (fh_…), used as it is, or an organisation
 * management key (fhm_…): then the portal's own tap is looked up by name, or created once.
 */
export async function tapToken(ctx: Fetcher, key: string): Promise<{ token: string; created: boolean }> {
  if (!key.startsWith("fhm_")) return { token: key, created: false };
  type Tap = { id?: string; name?: string; token?: string; status?: string };
  const taps = listOf<Tap>(await call(ctx, key, "GET", "/v1/taps"), "taps");
  const mine = taps.find((t) => t.name === PORTAL_TAP_NAME && t.token);
  if (mine?.token) return { token: mine.token, created: false };
  const made = await call<Tap & { tap?: Tap; data?: Tap }>(ctx, key, "POST", "/v1/taps", { name: PORTAL_TAP_NAME });
  const token = made?.token ?? made?.tap?.token ?? made?.data?.token;
  if (!token) throw new Error("Firehose created the tap but sent no tap token");
  return { token, created: true };
}

/** Makes the tap's rules match the websites: one rule per website (tagged with its id); other rules are left alone. */
export async function syncRules(ctx: Fetcher, token: string, sites: MentionSite[]): Promise<{ byRule: Map<string, MentionSite>; created: number; updated: number }> {
  const rules = listOf<FirehoseRule>(await call(ctx, token, "GET", "/v1/rules"), "rules");
  const byRule = new Map<string, MentionSite>();
  let created = 0, updated = 0;
  for (const site of sites) {
    const value = mentionRule(site);
    if (!value) continue;
    const tag = ruleTag(site.id);
    const existing = rules.find((r) => r.tag === tag);
    let id = existing?.id;
    if (!existing) {
      const r = await call<FirehoseRule & { data?: FirehoseRule; rule?: FirehoseRule }>(ctx, token, "POST", "/v1/rules", { value, tag });
      id = r?.id ?? r?.data?.id ?? r?.rule?.id;
      created++;
    } else if (existing.value !== value) {
      await call(ctx, token, "PUT", `/v1/rules/${encodeURIComponent(String(existing.id))}`, { value, tag });
      updated++;
    }
    if (id !== undefined && id !== null) byRule.set(String(id), site);
  }
  // rules of ours for a website that no longer exists are ignored (deleting a rule is permanent; that is a person's call)
  for (const r of rules) {
    const siteId = siteIdOfTag(r.tag);
    const site = siteId ? sites.find((s) => s.id === siteId) : undefined;
    if (site && r.id !== undefined && !byRule.has(String(r.id))) byRule.set(String(r.id), site);
  }
  return { byRule, created, updated };
}

export interface StreamPart { updates: FirehoseUpdate[]; lastId: string | null; ended: "end" | "closed" | "aborted"; error: string | null }

/** One stream connection: resumes after `lastId` (or replays the last `since` when there is none). */
export async function readStream(ctx: Fetcher, token: string, o: { lastId: string | null; since: string; timeoutS?: number; limit?: number }): Promise<StreamPart> {
  const timeoutS = o.timeoutS ?? STREAM_TIMEOUT_S;
  const q = new URLSearchParams({ timeout: String(timeoutS), limit: String(o.limit ?? STREAM_LIMIT) });
  if (!o.lastId) q.set("since", o.since);
  const res = await ctx.fetch(`${FIREHOSE_BASE}/v1/stream?${q}`, {
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", "cache-control": "no-cache", "user-agent": USER_AGENT,
      ...(o.lastId ? { "last-event-id": o.lastId } : {}) },
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout((timeoutS + 30) * 1000)]),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new FirehoseError(res.status, `Firehose stream returned HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`);
  }
  const parser = new SseParser();
  parser.lastId = o.lastId;
  const updates: FirehoseUpdate[] = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let ended: StreamPart["ended"] = "closed", error: string | null = null;
  try {
    outer: for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const ev of parser.feed(decoder.decode(value, { stream: true }))) {
        if (ev.event === "update") {
          try { updates.push(JSON.parse(ev.data) as FirehoseUpdate); } catch { /* skip a malformed match */ }
        } else if (ev.event === "error") {
          let msg = ev.data;
          try { const j = JSON.parse(ev.data) as Record<string, unknown>; msg = String(j.message ?? j.error ?? ev.data); } catch { /* plain text */ }
          error = msg.slice(0, 300);
          ended = "end";
          break outer;
        } else if (ev.event === "end") {
          ended = "end";
          break outer;
        }
      }
    }
  } catch (e) {
    if (!ctx.signal.aborted && (e as Error).name !== "TimeoutError" && (e as Error).name !== "AbortError") throw e;
    ended = "aborted";
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { updates, lastId: parser.lastId, ended, error };
}

/** The resume point saved by the last run that had one. */
async function savedCursor(ctx: TaskContext): Promise<string | null> {
  const { data } = await ctx.db.from("research_runs").select("cursor").eq("mode", "brand_mentions")
    .order("started_at", { ascending: false }).limit(20);
  for (const r of (data ?? []) as { cursor: Record<string, unknown> | null }[]) {
    const id = r.cursor?.last_event_id;
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/**
 * Daily: brand mentions of all three websites on other websites, from Firehose (by Ahrefs). Keeps one rule per website
 * on the tap, reads the matches since the last run (resuming from the saved event id; Firehose keeps 24 hours), and
 * stores each page once per website with whether it already links to the website. Unlinked mentions are link-building
 * leads; nothing is sent to anyone. ACTUAL data: what Ahrefs' crawler found on the page.
 */
export const brandMentions: TaskHandler = async (ctx) => {
  if (ctx.siteId !== MENTIONS_SITE_ID) return { status: "skipped", summary: "Brand mentions run under Top Tier for every website" };
  const key = ctx.env.FIREHOSE_API_KEY?.trim();
  if (!key) return { status: "skipped", summary: "FIREHOSE_API_KEY is not set: brand mentions are off" };
  const errors: { step: string; message: string }[] = [];
  const counts: Record<string, unknown> = {};
  let requests = 0;
  const fetchCounted: typeof fetch = (input, init) => { requests++; return ctx.fetch(input, init); };
  const fc: Fetcher = { fetch: fetchCounted, signal: ctx.signal };

  const { data: siteRows, error: sitesErr } = await ctx.db.from("companies").select("id, short_name, domain, brand_names").order("sort_order");
  if (sitesErr) throw new Error(`Could not list the websites: ${sitesErr.message}`);
  const sites = (siteRows ?? []) as MentionSite[];

  const previous = await savedCursor(ctx);
  let lastId = previous;
  const rows: MentionRow[] = [];
  try {
    const { token, created: tapCreated } = await tapToken(fc, key);
    if (tapCreated) counts.tap_created = true;
    if (ctx.dryRun) {
      return { status: "succeeded", counts: { websites: sites.length, rules: sites.filter((s) => mentionRule(s)).length },
        summary: "Dry run: rules checked, stream not read" };
    }
    const { byRule, created, updated } = await syncRules(fc, token, sites);
    Object.assign(counts, { rules: byRule.size, rules_created: created, rules_updated: updated });

    let matches = 0, connections = 0;
    for (; connections < MAX_CONNECTIONS && !ctx.signal.aborted; ) {
      connections++;
      const part = await readStream(fc, token, { lastId, since: "24h" });
      lastId = part.lastId ?? lastId;
      matches += part.updates.length;
      for (const u of part.updates) {
        const site = byRule.get(String(u.query_id ?? ""));
        const row = site ? mentionFromUpdate(u, site, ctx.now()) : null;
        if (row) rows.push(row);
      }
      if (part.error) { errors.push({ step: "stream", message: part.error }); break; }
      if (part.updates.length < STREAM_LIMIT) break;      // drained: the next connection would only wait
    }
    Object.assign(counts, { matches, connections });
  } catch (e) {
    const err = e as Error & { status?: number };
    const hint = err instanceof FirehoseError && err.status === 401 ? " (check FIREHOSE_API_KEY: a tap token fh_… or a management key fhm_…)"
      : err instanceof FirehoseError && err.status === 402 ? " (no Firehose credit left on the plan)" : "";
    errors.push({ step: "firehose", message: `${err.message}${hint}` });
  } finally {
    await recordUsage(ctx.db, "firehose", "stream", requests);
  }

  let saved = { added: 0, updated: 0 };
  if (rows.length) {
    const { data, error } = await ctx.db.rpc("record_brand_mentions", { p_rows: rows });
    if (error) {
      errors.push({ step: "save", message: error.message });
      lastId = previous;   // not saved: read the same matches again next time (Firehose keeps 24 hours)
    } else saved = data as typeof saved;
  }
  const perSite = Object.fromEntries(sites.map((s) => [s.short_name, rows.filter((r) => r.company_id === s.id).length]));
  Object.assign(counts, { mentions_added: saved.added, mentions_seen_again: saved.updated, per_website: perSite,
    unlinked: rows.filter((r) => r.links_to_site === false).length });

  const summary = `${saved.added} new brand mention(s)${saved.updated ? `, ${saved.updated} seen again` : ""}`
    + (rows.length ? ` (${Object.entries(perSite).filter(([, n]) => n).map(([s, n]) => `${s} ${n}`).join(", ")})` : "");
  const anyWork = counts.matches !== undefined;
  return {
    status: ctx.signal.aborted ? "partial" : !errors.length ? "succeeded" : anyWork ? "partial" : "failed",
    counts, errors, summary,
    cursor: lastId ? { last_event_id: lastId } : undefined,
  };
};

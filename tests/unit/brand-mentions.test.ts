import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  SseParser, linksToSite, mentionFromUpdate, mentionRule, mentionSnippet, mentionTerms, ruleTag, type MentionSite,
} from "@/lib/seo/brand-mentions";
import { brandMentions, tapToken } from "@/lib/runner/jobs/brand-mentions";
import type { TaskContext } from "@/lib/runner/tasks";

const TOP: MentionSite = { id: "00000000-0000-0000-0000-000000000001", short_name: "Top Tier", domain: "toptiertechservices.com",
  brand_names: ["Top Tier Technical Services", "Top Tier Technical", "TopTier", "Top Tier", "توب تير"] };
const RAPID: MentionSite = { id: "00000000-0000-0000-0000-000000000002", short_name: "Rapid Plumbers", domain: "rapidplumbersdubai.com",
  brand_names: ["Rapid Plumbers Dubai", "Rapid Plumbers", "rapidplumbersdubai"] };

describe("brand mention rules", () => {
  it("searches only distinctive names and the domain (short generic names would match unrelated pages)", () => {
    expect(mentionTerms(TOP)).toEqual(["Top Tier Technical Services", "Top Tier Technical", "toptiertechservices.com"]);
    expect(mentionTerms(RAPID)).toEqual(["Rapid Plumbers Dubai", "rapidplumbersdubai", "rapidplumbersdubai.com"]);
  });

  it("matches new text or the title, on any website except the website's own", () => {
    expect(mentionRule(RAPID)).toBe('("Rapid Plumbers Dubai" OR title:"Rapid Plumbers Dubai" OR "rapidplumbersdubai" OR title:"rapidplumbersdubai"'
      + ' OR "rapidplumbersdubai.com" OR title:"rapidplumbersdubai.com") AND NOT domain:*rapidplumbersdubai.com');
    expect(mentionRule({ ...TOP, brand_names: ['Say "Hi" \\ Co Ltd'], domain: "x.com" })).toContain('"Say \\"Hi\\" \\\\ Co Ltd"');
  });
});

describe("the SSE stream", () => {
  it("splits events across chunks, joins data lines, keeps the last id and skips comments", () => {
    const p = new SseParser();
    expect(p.feed("event: connected\ndata: {}\n\n: keep-alive\n\nevent: upd")).toEqual([{ event: "connected", data: "{}", id: null }]);
    expect(p.feed('ate\r\nid: 41\r\ndata: {"a":\r\ndata: 1}\r\n\r\nid: 42\nevent: update\ndata: {}\n')).toEqual([
      { event: "update", data: '{"a":\n1}', id: "41" }]);
    expect(p.lastId).toBe("41");
    expect(p.feed("\nevent: end\ndata: {}\n\n").map((e) => e.event)).toEqual(["update", "end"]);
    expect(p.lastId).toBe("42");
  });
});

describe("a match becomes a mention", () => {
  const doc = {
    url: "https://www.dubaiblog.ae/best-handyman?ref=x", title: "  Best handyman   companies in Dubai ", publish_time: "2027-01-03T10:00:00Z",
    language: "en", domain_rating: 41.6, page_category: ["/Home & Garden"],
    diff: { chunks: [{ typ: "del", text: "Top Tier Technical Services old" }, { typ: "ins", text: `${"word ".repeat(60)}We hired Top Tier Technical Services for our villa and they were great.` }] },
    markdown: "We hired [Top Tier](https://www.toptiertechservices.com/services) for our villa.",
  };

  it("keeps the text around the mention, the DR and whether the page links to the website", () => {
    const m = mentionFromUpdate({ query_id: "r1", matched_at: "2027-01-03T11:00:00Z", document: doc }, TOP, new Date());
    expect(m).toMatchObject({ company_id: TOP.id, url: "https://www.dubaiblog.ae/best-handyman?ref=x", domain: "dubaiblog.ae",
      title: "Best handyman companies in Dubai", domain_rating: 42, language: "en", links_to_site: true,
      matched_at: "2027-01-03T11:00:00.000Z", published_at: "2027-01-03T10:00:00.000Z" });
    expect(m!.snippet).toMatch(/^…word .*We hired Top Tier Technical Services for our villa/);
    expect(m!.snippet!.length).toBeLessThanOrEqual(320);
  });

  it("tells linked, unlinked and unknown apart, and ignores the website's own pages", () => {
    expect(linksToSite({ markdown: "Call Top Tier Technical Services on 04…" }, TOP.domain)).toBe(false);
    expect(linksToSite({ markdown: "[x](https://toptiertechservices.com.fake.net/)" }, TOP.domain)).toBe(false);
    expect(linksToSite({ markdown: '<a href="https://toptiertechservices.com/">x</a>' }, TOP.domain)).toBe(true);
    expect(linksToSite({}, TOP.domain)).toBeNull();
    expect(mentionFromUpdate({ document: { url: "https://blog.toptiertechservices.com/x" } }, TOP, new Date())).toBeNull();
    expect(mentionFromUpdate({ document: { url: "not a url" } }, TOP, new Date())).toBeNull();
    expect(mentionSnippet({ diff: { chunks: [{ typ: "ins", text: "nothing here" }] } }, mentionTerms(TOP))).toBeNull();
  });
});

// ----------------------------------------------------------------- the job against a fake Firehose

type Call = { method: string; path: string; body?: unknown; auth: string | null; lastEventId: string | null };
function fakeFirehose(o: { rules?: unknown[]; stream: string[]; taps?: unknown }) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const h = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    calls.push({ method, path: u.pathname + u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: h.get("authorization"), lastEventId: h.get("last-event-id") });
    if (u.pathname === "/v1/taps") return Response.json(method === "GET" ? (o.taps ?? { data: [] }) : { id: "tap1", name: "Top Tier SEO portal", token: "fh_created" });
    if (u.pathname === "/v1/rules" && method === "GET") return Response.json({ data: o.rules ?? [] });
    if (u.pathname === "/v1/rules" && method === "POST") return Response.json({ id: `rule-${(init?.body as string).includes("rapid") ? "rapid" : "top"}`, ...JSON.parse(String(init?.body)) });
    if (u.pathname.startsWith("/v1/rules/")) return Response.json({ ok: true });
    if (u.pathname === "/v1/stream") {
      const body = o.stream.shift() ?? "event: end\ndata: {}\n\n";
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function fakeDb(cursorRows: unknown[] = []) {
  const rpcs: { fn: string; args: Record<string, unknown> }[] = [];
  const chain = (rows: unknown[]) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit"]) q[m] = () => q;
    q.then = (res: (v: unknown) => unknown) => res({ data: rows, error: null });
    return q;
  };
  const db = {
    from: (t: string) => chain(t === "companies" ? [TOP, RAPID] : cursorRows),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcs.push({ fn, args });
      if (fn === "record_brand_mentions") return { data: { added: (args.p_rows as unknown[]).length, updated: 0 }, error: null };
      return { data: null, error: null };
    },
  };
  return { db: db as unknown as SupabaseClient, rpcs };
}

const ctxFor = (fetch: typeof globalThis.fetch, db: SupabaseClient, env: Record<string, string>): TaskContext => ({
  db, siteId: TOP.id, runId: "run1", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {},
  params: {}, env, fetch, now: () => new Date("2027-01-03T12:00:00Z"),
});

const update = (id: string, queryId: string, url: string, text: string, markdown?: string) =>
  `id: ${id}\nevent: update\ndata: ${JSON.stringify({ query_id: queryId, matched_at: "2027-01-03T11:00:00Z", document: { url, title: "T", diff: { chunks: [{ typ: "ins", text }] }, markdown } })}\n\n`;

describe("the brand_mentions job", () => {
  it("is skipped without FIREHOSE_API_KEY, and under the other websites (it runs once, under Top Tier, for all)", async () => {
    const { fetch, calls } = fakeFirehose({ stream: [] });
    expect((await brandMentions(ctxFor(fetch, fakeDb().db, {}))).status).toBe("skipped");
    const r = await brandMentions({ ...ctxFor(fetch, fakeDb().db, { FIREHOSE_API_KEY: "fh_t" }), siteId: RAPID.id });
    expect(r).toMatchObject({ status: "skipped", summary: "Brand mentions run under Top Tier for every website" });
    expect(calls).toEqual([]);
  });

  it("creates one rule per website, reads the last 24 hours, files each match under its website and saves the resume point", async () => {
    const { fetch, calls } = fakeFirehose({ stream: [
      "event: connected\ndata: {}\n\n"
        + update("e1", "rule-top", "https://news.ae/a", "Top Tier Technical Services fixed it", "no link here")
        + update("e2", "rule-rapid", "https://forum.ae/b", "try rapidplumbersdubai.com", "[x](https://rapidplumbersdubai.com)")
        + update("e3", "someone-elses-rule", "https://other.ae/c", "unrelated")
        + "event: end\ndata: {}\n\n",
    ] });
    const { db, rpcs } = fakeDb();
    const r = await brandMentions(ctxFor(fetch, db, { FIREHOSE_API_KEY: "fh_tap_token" }));

    expect(r.status).toBe("succeeded");
    expect(calls.filter((c) => c.method === "POST" && c.path === "/v1/rules").map((c) => (c.body as { tag: string }).tag))
      .toEqual([ruleTag(TOP.id), ruleTag(RAPID.id)]);
    const stream = calls.find((c) => c.path.startsWith("/v1/stream"))!;
    expect(stream.path).toContain("since=24h");
    expect(stream.lastEventId).toBeNull();
    expect(calls.every((c) => c.auth === "Bearer fh_tap_token")).toBe(true);
    const saved = rpcs.find((x) => x.fn === "record_brand_mentions")!.args.p_rows as { company_id: string; url: string; links_to_site: boolean }[];
    expect(saved.map((s) => [s.company_id, s.url, s.links_to_site])).toEqual([[TOP.id, "https://news.ae/a", false], [RAPID.id, "https://forum.ae/b", true]]);
    expect(r.cursor).toEqual({ last_event_id: "e3" });
    expect(r.counts).toMatchObject({ matches: 3, mentions_added: 2, unlinked: 1, per_website: { "Top Tier": 1, "Rapid Plumbers": 1 } });
    expect(JSON.stringify(r)).not.toContain("fh_tap_token");
  });

  it("resumes from the saved event and updates a rule whose names changed, without touching other rules", async () => {
    const { fetch, calls } = fakeFirehose({
      rules: [{ id: "rule-top", tag: ruleTag(TOP.id), value: "old" }, { id: "rule-rapid", tag: ruleTag(RAPID.id), value: mentionRule(RAPID) },
        { id: "theirs", tag: "my own rule", value: "x" }],
      stream: ["event: end\ndata: {}\n\n"],
    });
    const r = await brandMentions(ctxFor(fetch, fakeDb([{ cursor: {} }, { cursor: { last_event_id: "e9" } }]).db, { FIREHOSE_API_KEY: "fh_t" }));
    expect(calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /v1/rules/rule-top"]);
    const stream = calls.find((c) => c.path.startsWith("/v1/stream"))!;
    expect(stream.lastEventId).toBe("e9");
    expect(stream.path).not.toContain("since=");
    expect(r.cursor).toEqual({ last_event_id: "e9" });
  });

  it("reports a stream error and an invalid key clearly", async () => {
    const withError = fakeFirehose({ rules: [], stream: ['event: error\ndata: {"message":"No credit left"}\n\n'] });
    const r1 = await brandMentions(ctxFor(withError.fetch, fakeDb().db, { FIREHOSE_API_KEY: "fh_t" }));
    expect(r1.errors).toEqual([{ step: "stream", message: "No credit left" }]);
    expect(r1.status).toBe("partial");

    const denied = (async () => new Response('{"message":"invalid token"}', { status: 401 })) as unknown as typeof globalThis.fetch;
    const r2 = await brandMentions(ctxFor(denied, fakeDb().db, { FIREHOSE_API_KEY: "fh_bad" }));
    expect(r2.status).toBe("failed");
    expect((r2.errors as { message: string }[])[0].message).toMatch(/HTTP 401: invalid token \(check FIREHOSE_API_KEY/);
  });

  it("uses the portal's own tap with a management key, creating it once", async () => {
    const existing = fakeFirehose({ stream: [], taps: { data: [{ id: "t0", name: "Other", token: "fh_other" }, { id: "t1", name: "Top Tier SEO portal", token: "fh_portal" }] } });
    expect(await tapToken({ fetch: existing.fetch, signal: new AbortController().signal }, "fhm_key")).toEqual({ token: "fh_portal", created: false });
    const none = fakeFirehose({ stream: [] });
    expect(await tapToken({ fetch: none.fetch, signal: new AbortController().signal }, "fhm_key")).toEqual({ token: "fh_created", created: true });
    expect(none.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/taps", "POST /v1/taps"]);
  });
});

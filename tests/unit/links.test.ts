import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  anchorPosition, arEntries, checkLiveLink, contextScore, contextsAround, fieldOf, visibleMarkup, MIN_CONTEXT_MATCH, richFields, editArJson, findEnglishLiteral, hashText, linkInRaw, linkProblems, stringLiterals,
  type LinkChange,
} from "@/lib/changes/links";
import { planLinkEdits } from "@/lib/runner/jobs/link-changes";
import { keepPlaceable } from "@/lib/runner/jobs/technical-audit";
import { changeRequests } from "@/lib/runner/jobs/change-requests";
import type { TaskContext } from "@/lib/runner/tasks";

const SITE = "https://www.toptiertechservices.com";

// A small copy of the website's data files and Arabic translations (same shapes as the real ones). "intro" and
// "paragraphs" already carry links (so the website shows them with link support); "quickAnswer" never does.
const existingLinks = Array.from({ length: 5 }, (_, i) => `      "See our [[service ${i}|/services/s${i}]] page for details about job ${i}.",`).join("\n");
const servicesData = `export const services = [
  {
    slug: "plumbing",
    title: "Plumbing Services",
    quickAnswer: "Our plumbers handle leak detection and repairs across Dubai, usually the same day, with a written quote first.",
    intro: [
      "Most leaks start small. We find hidden leaks with leak detection first, then repair the pipe without breaking more tiles than needed.",
      "Blocked drains, low pressure and dripping taps are fixed the same day in most villas and apartments.",
      "Water heaters repaired the same day, and the pressure relief valve checked on every visit.",
${existingLinks}
    ],
    faqs: [{ question: "Do you do leak detection?", answer: "Yes, leak detection is part of every plumbing visit, with a written report." }],
  },
];
`;
const areaContent = `export const guides = {
  "ac:mirdif": {
    title: "AC Repair and Maintenance for Mirdif Villas",
    paragraphs: [
      "Mirdif villas often run several split units. A yearly [[maintenance contract|/maintenance-contracts]] keeps them serviced before summer.",
${existingLinks}
    ],
  },
};
`;
const files = { "src/lib/services-data.ts": servicesData, "src/lib/area-content.ts": areaContent };
const P1 = "Most leaks start small. We find hidden leaks with leak detection first, then repair the pipe without breaking more tiles than needed.";
const AR1 = "معظم التسربات تبدأ صغيرة. نكتشف التسربات المخفية بأجهزة كشف التسرب أولًا، ثم نصلح الأنبوب دون كسر بلاط أكثر من اللازم.";
const EN2 = "Water heaters repaired the same day, and the pressure relief valve checked on every visit.";
const AR2 = "نصلح سخانات المياه في نفس اليوم، ونفحص صمام تنفيس الضغط في كل زيارة.";
const QA = "Our plumbers handle leak detection and repairs across Dubai, usually the same day, with a written quote first.";
const AR_QA = "يتولى سباكونا كشف التسربات والإصلاحات في دبي، غالبًا في نفس اليوم، مع عرض سعر مكتوب أولًا.";
// keep the fixture's keys sorted like the real file
const arText = editArJson(`{\n "zz1": "آخر"\n}\n`, { [hashText(P1)]: AR1, [hashText(EN2)]: AR2, [hashText(QA)]: AR_QA });

const change = (o: Partial<LinkChange>): LinkChange => ({
  suggestion_id: "s1", source_page_id: "p-src", source_path: "/services/plumbing-dubai", source_url: `${SITE}/services/plumbing-dubai`, locale: "en",
  target_page_id: "p-tgt", target_path: "/services/leak-detection-dubai", link_href: "/services/leak-detection-dubai",
  anchor: "leak detection", context: "…start small. We find hidden leaks with leak detection first, then repair the pipe without breaking more tiles…", ...o,
});

describe("website text helpers", () => {
  it("computes the same translation keys as the website (src/i18n/hash.ts)", () => {
    expect(hashText("Villa maintenance in Dubai")).toBe("gfl7fp4z9a");
    expect(hashText("We fix leaks with [[leak detection|/services/leak-detection-dubai]] first.")).toBe("l2itg0b21l");
    expect(hashText("تجديد الفلل في البراري")).toBe("11ohzsua23f");
    expect(hashText("")).toBe("wvjl67o803");
  });

  it("finds whole-word anchors outside existing links, any letter case", () => {
    expect(anchorPosition("Use a Maintenance Contract today", "maintenance contract")).toBe(6);
    expect(anchorPosition("A [[maintenance contract|/x]] helps", "maintenance contract")).toBe(-1);
    expect(anchorPosition("unleak detection", "leak detection")).toBe(-1);
    expect(linkInRaw("Use a Maintenance Contract today", "maintenance contract", "/maintenance-contracts"))
      .toBe("Use a [[Maintenance Contract|/maintenance-contracts]] today");
  });

  it("scores the surrounding text, ignoring markup and spacing", () => {
    expect(contextScore("we find hidden leaks with leak detection first, then", "leak detection", "…hidden leaks with leak detection first, then repair…")).toBeGreaterThanOrEqual(MIN_CONTEXT_MATCH);
    expect(contextScore("leak detection is part of every visit", "leak detection", "…hidden leaks with leak detection first…")).toBeLessThan(10);
  });

  it("reads string literals with escapes", () => {
    const l = stringLiterals('const a = "He said \\"hi\\" to me"; const b = "x";');
    expect(l.map((x) => x.value)).toEqual(['He said "hi" to me']);
  });

  it("keeps ar.json byte-for-byte when nothing changes, and adds keys in sorted position", () => {
    const original = `{\n "a1": "واحد",\n "c3": "ثلاثة"\n}\n`;
    expect(editArJson(original, {})).toBe(original);
    expect(editArJson(original, { b2: "اثنان" })).toBe(`{\n "a1": "واحد",\n "b2": "اثنان",\n "c3": "ثلاثة"\n}\n`);
    expect(editArJson(original, { c3: "ثلاثة [[x|/y]]" }, ["a1"])).toBe(`{\n "c3": "ثلاثة [[x|/y]]"\n}\n`);
  });
});

describe("finding the paragraph", () => {
  it("picks the paragraph that matches the context, not another mention", () => {
    const r = findEnglishLiteral(files, "leak detection", change({}).context);
    expect("hit" in r && r.hit.value).toBe(P1);
    const faq = findEnglishLiteral(files, "leak detection", "…Yes, leak detection is part of every plumbing visit…");
    expect("hit" in faq && faq.hit.value).toMatch(/^Yes, leak detection/);
  });

  it("refuses to guess", () => {
    expect(findEnglishLiteral(files, "leak detection", "…a completely different sentence with leak detection in it…")).toMatchObject({ problem: expect.stringMatching(/not found/) });
    const dup = { a: 'x = ["Call us for leak detection in Dubai villas and apartments today."]', b: 'y = ["Book leak detection in Dubai villas and apartments today please."]' };
    expect(findEnglishLiteral(dup, "leak detection", "leak detection in Dubai villas and apartments today")).toMatchObject({ problem: expect.stringMatching(/several/) });
  });
});

describe("planning the edits", () => {
  it("links an English paragraph and carries its Arabic translation to the new key", () => {
    const plan = planLinkEdits([change({})], files, arText);
    expect(plan.applied).toHaveLength(1);
    const edited = plan.fileEdits["src/lib/services-data.ts"];
    expect(edited).toContain("hidden leaks with [[leak detection|/services/leak-detection-dubai]] first");
    expect(edited.replace("[[leak detection|/services/leak-detection-dubai]]", "leak detection")).toBe(servicesData);   // nothing else changed
    const newValue = P1.replace("leak detection", "[[leak detection|/services/leak-detection-dubai]]");
    const ar = arEntries(plan.arNew!);
    expect(ar.get(hashText(newValue))?.value).toBe(AR1);         // Arabic page keeps its text
    expect(ar.get(hashText(P1))?.value).toBe(AR1);               // old key kept (harmless)
  });

  it("links inside an Arabic translation for an Arabic page", () => {
    const c = change({ suggestion_id: "s2", locale: "ar", source_path: "/ar/اصلاح-سخانات-المياه/خدمات", anchor: "صمام تنفيس الضغط",
      context: "…في نفس اليوم، ونفحص صمام تنفيس الضغط في كل زيارة.", link_href: "/blog/water-heater-leaking-from-bottom" });
    const plan = planLinkEdits([c], files, arText);
    expect(plan.applied).toHaveLength(1);
    expect(plan.fileEdits).toEqual({});
    expect([...arEntries(plan.arNew!).values()].map((v) => v.value)).toContain("نصلح سخانات المياه في نفس اليوم، ونفحص [[صمام تنفيس الضغط|/blog/water-heater-leaking-from-bottom]] في كل زيارة.");
  });

  it("puts two links in one paragraph, and skips what cannot be placed", () => {
    const two = [change({}), change({ suggestion_id: "s3", anchor: "hidden leaks", target_path: "/blog/hidden-leaks", link_href: "/blog/hidden-leaks",
      context: "Most leaks start small. We find hidden leaks with leak detection first" }),
      change({ suggestion_id: "s4", anchor: "maintenance contract", context: "…several split units. A yearly maintenance contract keeps them…" }),
      change({ suggestion_id: "s5", anchor: "garden lighting", context: "…install garden lighting for villas…" })];
    const plan = planLinkEdits(two, files, arText);
    expect(plan.applied.map((c) => c.suggestion_id)).toEqual(["s1", "s3"]);
    expect(plan.skipped.map((s) => [s.change.suggestion_id, s.problem])).toEqual([
      ["s4", expect.stringMatching(/already a link in that paragraph/)], ["s5", expect.stringMatching(/not found/)]]);
    expect(plan.fileEdits["src/lib/services-data.ts"]).toContain("We find [[hidden leaks|/blog/hidden-leaks]] with [[leak detection|/services/leak-detection-dubai]] first");
    // the Arabic translation follows both edits to the final key
    const final = P1.replace("hidden leaks", "[[hidden leaks|/blog/hidden-leaks]]").replace("leak detection", "[[leak detection|/services/leak-detection-dubai]]");
    expect(arEntries(plan.arNew!).get(hashText(final))?.value).toBe(AR1);
  });

  it("never links text the website shows without link support (English or Arabic)", () => {
    expect(richFields(files)).toEqual(new Set(["src/lib/services-data.ts#intro", "src/lib/area-content.ts#paragraphs"]));
    const qa = planLinkEdits([change({ suggestion_id: "q1", context: "Our plumbers handle leak detection and repairs across Dubai, usually the same day" })], files, arText);
    expect(qa.applied).toEqual([]);
    expect(qa.skipped[0].problem).toMatch(/"quickAnswer"\) is shown on the page without link support/);
    const qaAr = planLinkEdits([change({ suggestion_id: "q2", locale: "ar", anchor: "كشف التسربات", context: "يتولى سباكونا كشف التسربات والإصلاحات في دبي، غالبًا في نفس اليوم" })], files, arText);
    expect(qaAr.skipped[0].problem).toMatch(/quickAnswer/);
    expect(qa.fileEdits).toEqual({}); expect(qaAr.arNew).toBeNull();
  });

  it("uses a later place on the page when the first one is a summary without link support", () => {
    const c = change({ suggestion_id: "q3", context: "Our plumbers handle leak detection and repairs across Dubai, usually the same day" });
    const alts = new Map([["q3", contextsAround(`${QA} ${P1} Yes, leak detection is part of every plumbing visit.`, "leak detection")]]);
    const plan = planLinkEdits([c], files, arText, alts);
    expect(plan.applied).toHaveLength(1);
    expect(plan.fileEdits["src/lib/services-data.ts"]).toContain("hidden leaks with [[leak detection|/services/leak-detection-dubai]] first");
    expect(plan.fileEdits["src/lib/services-data.ts"]).toContain(`quickAnswer: "${QA}"`);   // summary untouched
  });

  it("needs the evidence in the same file: a blog FAQ answer is not a service FAQ answer", () => {
    const svc = `x = [${Array.from({ length: 3 }, (_, i) => `{ answer: "See [[item ${i}|/s/${i}]] here." }`).join(", ")}];`;
    const blog = 'y = [{ answer: "The pressure relief valve can drip when the pressure is too high in summer months." }];';
    const sub = (n: number) => `z = { intro: ["${Array.from({ length: n }, (_, i) => `[[a${i}|/x]]`).join(" ")} text"] };`;
    const rich = richFields({ "src/lib/services-data.ts": svc, "src/lib/blog-data.ts": blog, "src/lib/sub-services/a.ts": sub(1), "src/lib/sub-services/b.ts": sub(1) });
    expect(rich.has("src/lib/services-data.ts#answer")).toBe(true);
    expect(rich.has("src/lib/blog-data.ts#answer")).toBe(false);
    expect(rich.has("src/lib/sub-services/*#intro")).toBe(true);           // the sub-service files share one template
    const r = findEnglishLiteral({ "src/lib/services-data.ts": svc, "src/lib/blog-data.ts": blog }, "pressure relief valve",
      "The pressure relief valve can drip when the pressure is too high", rich);
    expect(r).toMatchObject({ problem: expect.stringMatching(/"answer"\) is shown on the page without link support/) });
  });

  it("detects link markup visible as text, ignoring scripts", () => {
    expect(visibleMarkup('<p>so our [[painting team|/services/painting]] or yours</p><script>{"t":"[[x|/y]]"}</script>')).toEqual(["[[painting team|/services/painting]]"]);
    expect(visibleMarkup('<p>fine</p><script>{"t":"[[x|/y]]"}</script>')).toEqual([]);
  });

  it("finds the field a text belongs to", () => {
    const src = 'x = { quickAnswer: "a b c", intro: ["first text", "second text"], faqs: [{ question: "q here", answer: "an answer" }] };';
    const field = (needle: string) => fieldOf(src, src.indexOf(needle));
    expect([field("a b c"), field("second text"), field("an answer"), field("q here")]).toEqual(["quickAnswer", "intro", "answer", "question"]);
  });

  it("validates a change", () => {
    expect(linkProblems([change({})])).toEqual([]);
    expect(linkProblems([change({ anchor: "plumbing" })]).join()).toMatch(/two words/);
    expect(linkProblems([change({ target_page_id: "p-src" })]).join()).toMatch(/itself/);
    expect(linkProblems([change({ context: "" })]).join()).toMatch(/technical audit/);
    expect(linkProblems(Array.from({ length: 11 }, () => change({}))).join()).toMatch(/1 to 10/);
  });

  it("verifies the live link by address and anchor text", () => {
    const c = change({});
    expect(checkLiveLink('<p>We use <a href="/services/leak-detection-dubai">leak detection</a>.</p>', c).ok).toBe(true);
    expect(checkLiveLink(`<a href="${SITE}/services/leak-detection-dubai/">Leak Detection</a>`, c).ok).toBe(true);
    expect(checkLiveLink('<a href="/services/plumbing-dubai">leak detection</a>', c).ok).toBe(false);
    const ar = change({ locale: "ar", target_path: "/ar/كشف-التسربات/خدمات" });
    expect(checkLiveLink(`<a href="/ar/${encodeURIComponent("كشف-التسربات")}/${encodeURIComponent("خدمات")}">leak detection</a>`, ar).ok).toBe(true);
  });
});

// ------------------------------------------------------------------ the job, end to end with a fake GitHub

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const b64 = (s: string) => Buffer.from(s).toString("base64");
const GH = "https://api.github.com/repos/engriqbalsaid/top-tier";

function fakeDb(crs: Record<string, unknown>[]) {
  const ops: { table: string; op: string; payload: unknown; ids?: unknown }[] = [];
  const chain = (table: string) => {
    let op = "select", payload: unknown = null, ids: unknown;
    const data = table === "change_requests" ? crs : table === "seo_settings" ? { site_url: `${SITE}/`, gsc_site_url: null, ga4_property_id: null } : null;
    const c: Record<string, unknown> = {};
    for (const m of ["select", "order", "limit", "eq"]) c[m] = () => c;
    c.in = (_k: string, v: unknown) => { ids = v; return c; };
    c.update = (p: unknown) => { op = "update"; payload = p; return c; };
    c.insert = (p: unknown) => { op = "insert"; payload = p; return c; };
    c.maybeSingle = async () => ({ data, error: null });
    c.then = (res: (v: unknown) => unknown) => { if (op !== "select") ops.push({ table, op, payload, ids }); return Promise.resolve({ data: op === "select" ? data : null, error: null }).then(res); };
    return c;
  };
  return { db: { from: chain, rpc: async () => ({ data: null, error: null }) } as unknown as SupabaseClient, ops };
}
const ENV = { GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY_B64: "" };
import { generateKeyPairSync } from "node:crypto";
ENV.GITHUB_APP_PRIVATE_KEY_B64 = Buffer.from(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString()).toString("base64");
const ctx = (db: SupabaseClient, f: typeof fetch): TaskContext => ({ db, siteId: "00000000-0000-0000-0000-000000000001", runId: "r", dryRun: false, signal: new AbortController().signal, cursor: {}, log: () => {},
  params: {}, env: ENV, fetch: f, now: () => new Date("2026-12-03T10:00:00Z") });
const linkCr = (o: Record<string, unknown>) => ({ id: "7a1b2c3d-1111-4111-8111-111111111111", kind: "internal_link", title: "Internal links: 2 link(s) on 1 page(s)", reason: "",
  changes: [change({}), change({ suggestion_id: "s5", anchor: "garden lighting", context: "…install garden lighting for villas…" })],
  pr_number: null, branch: null, merged_at: null, approved_by: "u1", last_check: null, ...o });

describe("link suggestions: only where a link can be added", () => {
  const page = (id: string, path: string, text = "") => [id, { id, locale: "en", path, url: `${SITE}${path}`, alternate_page_id: null, text }] as const;
  const pages = new Map([
    page("src", "/services/plumbing-dubai", `${QA} ${P1} Mirdif villas often run several split units. A yearly maintenance contract keeps them serviced before summer.`),
    page("leak", "/services/leak-detection-dubai"), page("amc", "/maintenance-contracts"), page("heat", "/services/water-heater-repair-dubai"),
  ]);
  const sugg = (target: string, anchor: string, context: string) => ({ source_page_id: "src", target_page_id: target, anchor_text: anchor, context, reason: "r", score: 1 });

  it("keeps a phrase in normal text, and drops one in text shown without links or already linked", () => {
    const rows = [
      sugg("leak", "leak detection", QA),          // first in the summary box (no links there), later in a normal paragraph
      sugg("amc", "maintenance contract", "A yearly maintenance contract keeps them serviced before summer."), // already a link
      sugg("heat", "relief valve", "the pressure relief valve checked on every visit"), // normal text
      sugg("heat", "same day with a written quote", QA), // only in the summary box
    ];
    const kept = keepPlaceable(rows, pages, { files, ar: arText }, 10);
    expect(kept.map((k) => k.anchor_text)).toEqual(["leak detection", "relief valve"]);
    expect(keepPlaceable(rows, pages, { files, ar: arText }, 1)).toHaveLength(1);
  });
});

describe("change_requests job: internal links", () => {
  it("opens a pull request that edits the data file and ar.json, listing the link it could not place", async () => {
    const { db, ops } = fakeDb([linkCr({ status: "approved" })]);
    const writes: { path: string; content: string }[] = [];
    let prBody = "";
    const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input), method = init.method ?? "GET";
      if (url.endsWith("/access_tokens")) return json({ token: "t" });
      if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "m" } });
      if (url.includes("/git/ref/heads/seo%2Fcr-")) return json({ message: "Not Found" }, 404);
      if (url === `${GH}/git/trees/main?recursive=1`) return json({ tree: [...Object.keys(files), "src/lib/sub-services/x.tsx", "src/app/page.tsx"].map((path) => ({ path, type: "blob" })) });
      const m = url.match(/\/contents\/(.+?)\?ref=(.+)$/);
      if (m && method === "GET") {
        const path = decodeURIComponent(m[1]), ref = decodeURIComponent(m[2]);
        const text = path === "src/i18n/ar.json" ? arText : (files as Record<string, string>)[path];
        if (!text || ref !== "main") return json({ message: "Not Found" }, 404);
        // ar.json is "over 1 MB": GitHub returns no content, then the raw text on a second request
        if (path === "src/i18n/ar.json") return new Headers(init.headers).get("accept") === "application/vnd.github.raw" ? new Response(text) : json({ encoding: "none", content: "", sha: "sha-ar" });
        return json({ encoding: "base64", content: b64(text), sha: `sha-${path}` });
      }
      if (url.endsWith("/git/refs") && method === "POST") return json({}, 201);
      if (url.includes("/contents/") && method === "PUT") { const b = JSON.parse(String(init.body)); writes.push({ path: decodeURIComponent(url.split("/contents/")[1]), content: Buffer.from(b.content, "base64").toString() }); return json({}); }
      if (url.includes("/pulls?state=open")) return json([]);
      if (url === `${GH}/pulls` && method === "POST") { prBody = JSON.parse(String(init.body)).body; return json({ number: 160, html_url: "https://github.com/engriqbalsaid/top-tier/pull/160", state: "open", merged: false, merged_at: null, head: { ref: "x" } }, 201); }
      throw new Error(`unexpected ${method} ${url}`);
    }) as typeof fetch;
    const r = await changeRequests(ctx(db, f));
    expect(r.counts).toMatchObject({ opened: 1 });
    expect(writes.map((w) => w.path).sort()).toEqual(["src/i18n/ar.json", "src/lib/services-data.ts"]);
    expect(writes.find((w) => w.path.endsWith(".ts"))!.content).toContain("[[leak detection|/services/leak-detection-dubai]]");
    expect(prBody).toMatch(/no wording changes/);
    expect(prBody).toMatch(/Not added automatically[\s\S]*garden lighting/);
    const upd = ops.find((o) => o.table === "change_requests")!.payload as Record<string, unknown>;
    expect(upd).toMatchObject({ status: "pr_opened", pr_number: 160, last_check: { applied: ["s1"], skipped: [{ suggestion_id: "s5" }] } });
    // the link that could not be placed goes back to the suggestions list (the next audit re-checks it)
    expect(ops.find((o) => o.table === "internal_link_suggestions")).toMatchObject({ payload: { status: "new" }, ids: ["s5"] });
  });

  it("closes (does not fail) a change whose links cannot be placed, with the reasons, and returns its suggestions to the list", async () => {
    const cr = linkCr({ status: "approved", changes: [
      change({ suggestion_id: "c1", anchor: "leak detection", context: "Our plumbers handle leak detection and repairs across Dubai, usually the same day" }),
      change({ suggestion_id: "c2", anchor: "maintenance contract", target_path: "/maintenance-contracts", link_href: "/maintenance-contracts",
        context: "Mirdif villas often run several split units. A yearly maintenance contract keeps them serviced before summer." }),
    ] });
    const { db, ops } = fakeDb([cr]);
    const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.endsWith("/access_tokens")) return json({ token: "t" });
      if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "m" } });
      if (url === `${GH}/git/trees/main?recursive=1`) return json({ tree: Object.keys(files).map((path) => ({ path, type: "blob" })) });
      const m = url.match(/\/contents\/(.+?)\?ref=main$/);
      if (m) {
        const path = decodeURIComponent(m[1]);
        if (path === "src/i18n/ar.json") return new Headers(init.headers).get("accept") === "application/vnd.github.raw" ? new Response(arText) : json({ encoding: "none", content: "", sha: "a" });
        return json({ encoding: "base64", content: b64((files as Record<string, string>)[path]), sha: "x" });
      }
      return json({ message: "Not Found" }, 404);
    }) as typeof fetch;
    const r = await changeRequests(ctx(db, f));
    expect(r.counts).toMatchObject({ closed: 1, failed: 0 });
    expect(ops.find((o) => o.table === "internal_link_suggestions")).toMatchObject({ payload: { status: "new" }, ids: ["c1", "c2"] });
    const upd = ops.find((o) => o.table === "change_requests")!.payload as Record<string, unknown>;
    expect(upd.status).toBe("closed");
    expect(upd.error).toBeNull();
    expect(String(upd.status_note)).toMatch(/^No link could be added automatically[\s\S]*"quickAnswer"\) is shown on the page without link support[\s\S]*the phrase is already a link in that paragraph/);
    expect(upd.last_check).toMatchObject({ applied: [], skipped: [{ suggestion_id: "c1" }, { suggestion_id: "c2" }] });
  });

  it("names the page template that holds a phrase the data files do not have", async () => {
    const TPL = "We also install garden lighting for villas and townhouses across Dubai, with timers and low-voltage fittings.";
    const tpl = { "src/app/[lang]/services/[slug]/page.tsx": `export default function Page() {\n  return <p>{t("${TPL}")}</p>;\n}\n` };
    const all = { ...files, ...tpl } as Record<string, string>;
    const cr = linkCr({ status: "approved", changes: [change({ suggestion_id: "g1", anchor: "garden lighting", target_path: "/services/garden-lighting", link_href: "/services/garden-lighting",
      context: "…We also install garden lighting for villas and townhouses across Dubai, with timers…" })] });
    const { db, ops } = fakeDb([cr]);
    const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.endsWith("/access_tokens")) return json({ token: "t" });
      if (url === `${GH}/git/ref/heads/main`) return json({ object: { sha: "m" } });
      if (url === `${GH}/git/trees/main?recursive=1`) return json({ tree: Object.keys(all).map((path) => ({ path, type: "blob" })) });
      const m = url.match(/\/contents\/(.+?)\?ref=main$/);
      if (m) {
        const path = decodeURIComponent(m[1]);
        if (path === "src/i18n/ar.json") return new Headers(init.headers).get("accept") === "application/vnd.github.raw" ? new Response(arText) : json({ encoding: "none", content: "", sha: "a" });
        return all[path] === undefined ? json({ message: "Not Found" }, 404) : json({ encoding: "base64", content: b64(all[path]), sha: "x" });
      }
      return json({ message: "Not Found" }, 404);
    }) as typeof fetch;
    const r = await changeRequests(ctx(db, f));
    expect(r.counts).toMatchObject({ closed: 1, failed: 0 });
    const upd = ops.find((o) => o.table === "change_requests")!.payload as Record<string, unknown>;
    expect(String(upd.status_note)).toContain("the text is in the page template src/app/[lang]/services/[slug]/page.tsx, not in a data file");
  });

  it("verifies the placed links after the merge and marks the suggestions done", async () => {
    const { db, ops } = fakeDb([linkCr({ status: "merged", merged_at: "2026-12-03T09:00:00Z", last_check: { applied: ["s1"], skipped: [{ suggestion_id: "s5", problem: "x" }] } })]);
    const f = (async (input: RequestInfo | URL) => String(input).startsWith(`${SITE}/services/plumbing-dubai`)
      ? new Response('<main><p>We find hidden leaks with <a href="/services/leak-detection-dubai">leak detection</a> first.</p></main>') : json({}, 404)) as typeof fetch;
    const r = await changeRequests(ctx(db, f));
    expect(r.counts).toMatchObject({ verified: 1 });
    expect(ops.find((o) => o.table === "internal_link_suggestions")).toMatchObject({ payload: { status: "done" }, ids: ["s1"] });
    expect(ops.find((o) => o.table === "change_requests")!.payload).toMatchObject({ status: "verified" });
  });
});

describe("explainTemplateSkips", () => {
  const TPL = "We also install garden lighting for villas and townhouses across Dubai, with timers and low-voltage fittings.";
  const AR_TPL = "نركّب أيضًا إنارة الحدائق للفلل والتاون هاوس في دبي، مع مؤقتات وتركيبات منخفضة الجهد.";
  const templates = { "src/components/garden-section.tsx": `export const G = () => <p>{t("${TPL}")}</p>;\n` };
  const ar = editArJson(arText, { [hashText(TPL)]: AR_TPL });

  it("names the template for English and Arabic phrases that are not in a data file, and keeps other reasons", async () => {
    const { explainTemplateSkips } = await import("@/lib/runner/jobs/link-changes");
    const out = explainTemplateSkips([
      { change: change({ suggestion_id: "e", anchor: "garden lighting", context: "…install garden lighting for villas and townhouses across Dubai…" }),
        problem: "the paragraph was not found in the website's data files (it may be in a page template)" },
      { change: change({ suggestion_id: "a", locale: "ar", anchor: "إنارة الحدائق", context: "…نركّب أيضًا إنارة الحدائق للفلل والتاون هاوس في دبي…" }),
        problem: "the Arabic text's English source was not found in the data files" },
      { change: change({ suggestion_id: "x" }), problem: "the anchor appears in several similar paragraphs" },
      { change: change({ suggestion_id: "n", anchor: "pool heating", context: "…nothing like this anywhere on the website at all…" }),
        problem: "the paragraph was not found in the website's data files (it may be in a page template)" },
    ], templates, ar);
    expect(out.map((s) => s.problem)).toEqual([
      expect.stringContaining("page template src/components/garden-section.tsx"),
      expect.stringContaining("page template src/components/garden-section.tsx"),
      "the anchor appears in several similar paragraphs",
      "the paragraph was not found in the website's data files (it may be in a page template)",
    ]);
  });
});

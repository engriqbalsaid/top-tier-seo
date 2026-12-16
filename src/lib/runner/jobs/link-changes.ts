// Internal-link change requests: opening the pull request and checking the live pages after the merge.
import {
  AR_FILE, arEntries, checkLiveLink, editArJson, fieldOf, findArabicEntry, findEnglishLiteral, hashText, linkInRaw, linkProblems, linkPullRequestText,
  contextsAround, findInTemplates, isRich, richFields, stringLiterals, TEMPLATE_FOLDERS, templateForKey, templateProblem, visibleMarkup,
  type LinkChange,
} from "@/lib/changes/links";
import { analyzePage } from "@/lib/audit/analyze";
import { BASE_BRANCH, type WebsiteRepo } from "@/lib/github/app";
import type { TaskContext } from "../tasks";
import { loadSettings } from "./common";

/** Folders whose files hold the website's English page text. */
export const DATA_FOLDERS = ["src/lib", "src/lib/sub-services"];

export interface LinkCr { id: string; title: string; reason: string; changes: LinkChange[]; merged_at: string | null; last_check: Record<string, unknown> | null }
type Update = (cr: { id: string; title: string }, patch: Record<string, unknown>, action?: string) => Promise<void>;
type Fail = (cr: { id: string; title: string }, message: string) => Promise<void>;

/**
 * Edits for a set of link changes, computed from the files on main. `alternatives` holds, per suggestion, the text
 * around later occurrences of the anchor on the live page: the first occurrence is often in a summary box that is
 * shown without links, while a later one sits in a normal paragraph.
 */
// The translations file parsed once per version (read only: planLinkEdits copies it before adding entries).
let arCache: { text: string; map: ReturnType<typeof arEntries> } | null = null;
function arIndex(text: string) {
  if (arCache?.text !== text) arCache = { text, map: arEntries(text) };
  return arCache.map;
}

// Every place an English text is used (an Arabic translation is shown wherever its English text is), per set of
// files. Field names are looked up only for the texts asked about: finding one means scanning back through the file.
const usesCache = new WeakMap<Record<string, string>, Map<string, { file: string; start: number }[]>>();
function textUses(files: Record<string, string>) {
  let byKey = usesCache.get(files);
  if (!byKey) {
    byKey = new Map();
    for (const [file, src] of Object.entries(files)) {
      for (const l of stringLiterals(src)) {
        const k = hashText(l.value);
        byKey.set(k, [...(byKey.get(k) ?? []), { file, start: l.start }]);
      }
    }
    usesCache.set(files, byKey);
  }
  const index = byKey;
  return { get: (key: string) => index.get(key)?.map((u) => ({ file: u.file, field: fieldOf(files[u.file], u.start) })) };
}

export function planLinkEdits(changes: LinkChange[], files: Record<string, string>, arText: string, alternatives: Map<string, string[]> = new Map()) {
  const ar = arIndex(arText);
  const arSet: Record<string, string> = {};
  const arValue = (key: string) => arSet[key] ?? ar.get(key)?.value;
  // current raw text of each edited literal, by file and position (several links may land in one paragraph)
  const literals = new Map<string, { file: string; start: number; end: number; raw: string; value: string }>();
  const applied: LinkChange[] = [], skipped: { change: LinkChange; problem: string }[] = [];
  // Only text the website already shows with links may get one (English and, via its English source, Arabic).
  const rich = richFields(files);
  const usesByKey = textUses(files);

  for (const c of changes) {
    if (c.locale === "en") {
      let found: ReturnType<typeof findEnglishLiteral> = { problem: "the paragraph was not found" };
      for (const ctx of [c.context, ...(alternatives.get(c.suggestion_id) ?? [])]) {
        const attempt = findEnglishLiteral(files, c.anchor, ctx, rich);
        if (!("problem" in attempt)) { found = attempt; break; }
        if (ctx === c.context) found = attempt;   // report the first place's problem if none works
      }
      if ("problem" in found) { skipped.push({ change: c, problem: found.problem }); continue; }
      const id = `${found.hit.file}:${found.hit.start}`;
      const cur = literals.get(id) ?? { file: found.hit.file, start: found.hit.start, end: found.hit.end, raw: found.hit.raw, value: found.hit.value };
      const raw = linkInRaw(cur.raw, c.anchor, c.link_href);
      if (!raw) { skipped.push({ change: c, problem: "the anchor is already linked in that paragraph" }); continue; }
      const value = JSON.parse(`"${raw}"`) as string;
      // The paragraph's Arabic translation moves to the new English text's key, so the Arabic page keeps its text.
      const translation = arValue(hashText(cur.value));
      if (translation !== undefined) arSet[hashText(value)] = translation;
      literals.set(id, { ...cur, raw, value });
      applied.push(c);
    } else {
      const merged = new Map(ar);
      for (const [k, v] of Object.entries(arSet)) merged.set(k, { line: -1, value: v });
      let found: { key: string; value: string } | null = null, problem = "the Arabic paragraph was not found in the translations";
      for (const ctx of [c.context, ...(alternatives.get(c.suggestion_id) ?? [])]) {
        const attempt = findArabicEntry(merged, c.anchor, ctx);
        const uses = "problem" in attempt ? [] : usesByKey.get(attempt.key) ?? [];
        const plain = uses.find((u) => !isRich(rich, u.file, u.field));
        if (!("problem" in attempt) && uses.length && !plain) { found = attempt; break; }
        if (ctx === c.context) {
          problem = "problem" in attempt ? attempt.problem
            : plain ? `that text ("${plain.field ?? "?"}") is shown on the page without link support` : "the Arabic text's English source was not found in the data files";
        }
      }
      if (!found) { skipped.push({ change: c, problem }); continue; }
      const value = linkInRaw(found.value, c.anchor, c.link_href);
      if (!value) { skipped.push({ change: c, problem: "the anchor is already linked in that paragraph" }); continue; }
      arSet[found.key] = value;
      applied.push(c);
    }
  }

  const fileEdits: Record<string, string> = {};
  const byFile = new Map<string, { start: number; end: number; raw: string }[]>();
  for (const l of literals.values()) byFile.set(l.file, [...(byFile.get(l.file) ?? []), l]);
  for (const [file, edits] of byFile) {
    let text = files[file];
    for (const e of [...edits].sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.raw + text.slice(e.end);
    fileEdits[file] = text;
  }
  const arNew = Object.keys(arSet).length ? editArJson(arText, arSet) : null;
  return { applied, skipped, fileEdits, arNew };
}

/** For each change, the text around every occurrence of its anchor on the live source page (own website only). */
async function liveAlternatives(ctx: TaskContext, changes: LinkChange[]): Promise<Map<string, string[]>> {
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const host = new URL(settings.site_url).hostname, origin = new URL(settings.site_url).origin;
  const texts = new Map<string, string | null>();
  const out = new Map<string, string[]>();
  for (const c of changes) {
    if (!texts.has(c.source_url)) {
      let text: string | null = null;
      try {
        const u = new URL(c.source_url);
        if (u.hostname === host && u.protocol === "https:") {
          const res = await ctx.fetch(u, { headers: { "user-agent": "TopTierSEO-Dashboard/1.0" }, redirect: "manual", signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) });
          if (res.status === 200) {
            const html = await res.text();
            text = analyzePage(html, { url: c.source_url, locale: c.locale, page_type: "service" },
              { status: 200, finalUrl: c.source_url, redirectChain: [], responseMs: 0, bytes: html.length, xRobotsTag: null, offsiteRedirect: null }, origin).content.text;
          }
        }
      } catch { /* the stored context is still tried */ }
      texts.set(c.source_url, text);
    }
    const text = texts.get(c.source_url);
    if (text) out.set(c.suggestion_id, contextsAround(text, c.anchor));
  }
  return out;
}

/** The website's English data files and Arabic translations on `ref`, which hold the text links are added to. */
export async function websiteTexts(repo: WebsiteRepo, ref = BASE_BRANCH): Promise<{ files: Record<string, string>; ar: string } | null> {
  // The English data files are needed for Arabic links too: they tell which texts the website shows with links.
  const files: Record<string, string> = {};
  const paths = (await repo.listFiles(ref, DATA_FOLDERS)).filter((p) => p.endsWith(".ts"));
  for (const p of paths) files[p] = (await repo.readFile(p, ref))?.text ?? "";
  const ar = await repo.readFile(AR_FILE, ref);
  return ar ? { files, ar: ar.text } : null;
}

/**
 * Which link changes the website's code can take: the same check the pull request makes, so a suggestion is only
 * offered where a link can really be added (not in card or menu text, not where the phrase is already a link).
 * `pageText` is each source page's crawled text, used to try every place the phrase appears.
 */
export function placeable(changes: LinkChange[], texts: { files: Record<string, string>; ar: string }, pageText: (url: string) => string | undefined) {
  const alternatives = new Map<string, string[]>();
  for (const c of changes) {
    const t = pageText(c.source_url);
    if (t) alternatives.set(c.suggestion_id, contextsAround(t, c.anchor));
  }
  return planLinkEdits(changes, texts.files, texts.ar, alternatives);
}

/** At most this many template files are read to explain skipped links (one API call each). */
const MAX_TEMPLATE_FILES = 400;

/** The website's page templates and components (.tsx under src/app and src/components) on `ref`. */
export async function websiteTemplates(repo: WebsiteRepo, ref = BASE_BRANCH): Promise<Record<string, string>> {
  const paths = (await repo.listFiles(ref, TEMPLATE_FOLDERS, true)).filter((p) => p.endsWith(".tsx")).slice(0, MAX_TEMPLATE_FILES);
  const out: Record<string, string> = {};
  for (const p of paths) out[p] = (await repo.readFile(p, ref))?.text ?? "";
  return out;
}

const NOT_IN_DATA = /^the paragraph was not found in the website's data files|^the Arabic text's English source was not found/;

/**
 * Says which page template holds the text of links that could not be placed because their paragraph is not in a data
 * file, so the person knows where to add them by hand. Other reasons are kept as they are.
 */
export function explainTemplateSkips(skipped: { change: LinkChange; problem: string }[], templates: Record<string, string>, arText: string,
  alternatives: Map<string, string[]> = new Map()) {
  const ar = arIndex(arText);
  return skipped.map((s) => {
    if (!NOT_IN_DATA.test(s.problem)) return s;
    const c = s.change;
    for (const ctx of [c.context, ...(alternatives.get(c.suggestion_id) ?? [])]) {
      let file: string | null = null;
      if (c.locale === "en") file = findInTemplates(templates, c.anchor, ctx);
      else {
        const entry = findArabicEntry(ar, c.anchor, ctx);
        if (!("problem" in entry)) file = templateForKey(templates, entry.key);
      }
      if (file) return { ...s, problem: templateProblem(file) };
    }
    return s;
  });
}

/** Suggestions of a link change that did not make it into a pull request go back to the list. */
export async function releaseSuggestions(ctx: TaskContext, ids: string[]) {
  if (!ids.length || ctx.dryRun) return;
  await ctx.db.from("internal_link_suggestions").update({ status: "new" }).in("id", ids).eq("status", "planned");
}

/** The file edits that place a link change's links on top of `ref` (main), or why none could be placed. */
export async function linkEdits(ctx: TaskContext, cr: LinkCr, repo: WebsiteRepo, ref = BASE_BRANCH) {
  const texts = await websiteTexts(repo, ref);
  if (!texts) return { error: `The website has no ${AR_FILE}.` } as const;
  const { files } = texts, ar = { text: texts.ar };
  const alternatives = await liveAlternatives(ctx, cr.changes);
  const plan = planLinkEdits(cr.changes, files, ar.text, alternatives);
  if (plan.skipped.some((x) => NOT_IN_DATA.test(x.problem))) {
    try { plan.skipped = explainTemplateSkips(plan.skipped, await websiteTemplates(repo, ref), ar.text, alternatives); }
    catch (e) { ctx.log("template_scan_failed", { message: (e as Error).message }); }
  }
  if (!plan.applied.length) {
    return { error: `None of the links could be placed: ${plan.skipped.map((s) => `"${s.change.anchor}" on ${s.change.source_path}: ${s.problem}`).join("; ")}`, skipped: plan.skipped } as const;
  }
  const writes: [string, string][] = [...Object.entries(plan.fileEdits), ...(plan.arNew ? [[AR_FILE, plan.arNew] as [string, string]] : [])];
  return { plan, writes } as const;
}

/** Writes files to a dashboard branch, one commit per changed file. */
export async function writeFiles(repo: WebsiteRepo, branch: string, writes: [string, string][], message: string) {
  for (const [path, content] of writes) {
    const onBranch = await repo.readFile(path, branch);
    if (onBranch?.text !== content) await repo.writeFile(path, branch, content, message, onBranch?.sha ?? null);
  }
}

export const linkCheck = (plan: { applied: LinkChange[]; skipped: { change: LinkChange; problem: string }[] }) => ({
  applied: plan.applied.map((c) => c.suggestion_id), skipped: plan.skipped.map((s) => ({ suggestion_id: s.change.suggestion_id, problem: s.problem })),
});

export async function openLinkPullRequest(ctx: TaskContext, cr: LinkCr, getRepo: () => Promise<WebsiteRepo>, update: Update, fail: Fail, counts: Record<string, number>) {
  const problems = linkProblems(cr.changes);
  if (problems.length) return fail(cr, problems.join(" "));
  if (ctx.dryRun) { counts.opened++; return; }
  const repo = await getRepo();
  const mainSha = await repo.branchSha(BASE_BRANCH);
  if (!mainSha) throw new Error("The website repository has no main branch");
  const edits = await linkEdits(ctx, cr, repo);
  if ("error" in edits) {
    // the next audit offers them again only where the website can take the link
    await releaseSuggestions(ctx, cr.changes.map((c) => c.suggestion_id));
    if (!edits.skipped?.length) return fail(cr, edits.error!);
    // Nothing to publish (e.g. every phrase is in a page template): close with the reasons instead of failing.
    counts.closed = (counts.closed ?? 0) + 1;
    return update(cr, {
      status: "closed", error: null, last_check: linkCheck({ applied: [], skipped: edits.skipped }),
      status_note: `No link could be added automatically, so no pull request was opened. Add them by hand or dismiss them: ${
        edits.skipped.map((x) => `"${x.change.anchor}" on ${x.change.source_path}: ${x.problem}`).join("; ")}`.slice(0, 2000),
    }, "change_request.closed");
  }
  const { plan, writes } = edits;
  await releaseSuggestions(ctx, plan.skipped.map((s) => s.change.suggestion_id));

  const text = linkPullRequestText(cr, plan.applied, plan.skipped, ctx.env.APP_URL);
  if (!(await repo.branchSha(text.branch))) await repo.createBranch(text.branch, mainSha);
  await writeFiles(repo, text.branch, writes, text.commitMessage);
  const pr = await repo.openPull(text.branch, text.title, text.body);
  counts.opened++;
  await update(cr, {
    status: "pr_opened", pr_number: pr.number, pr_url: pr.html_url, branch: text.branch, error: null, last_check: linkCheck(plan),
    status_note: `Pull request #${pr.number} opened with ${plan.applied.length} link(s)${plan.skipped.length ? `; ${plan.skipped.length} need adding by hand` : ""}`,
  }, "change_request.pr_opened");
}

const VERIFY_WINDOW_MS = 48 * 3_600_000;

export async function verifyLinks(ctx: TaskContext, cr: LinkCr, siteHost: string, update: Update, fail: Fail, counts: Record<string, number>) {
  const appliedIds = new Set(((cr.last_check?.applied as string[] | undefined) ?? cr.changes.map((c) => c.suggestion_id)));
  const toCheck = cr.changes.filter((c) => appliedIds.has(c.suggestion_id));
  const pages = new Map<string, string | null>();
  const results: Record<string, unknown>[] = [];
  let allOk = true;
  for (const c of toCheck) {
    const u = new URL(c.source_url);
    if (u.hostname !== siteHost || u.protocol !== "https:") { allOk = false; results.push({ url: c.source_url, error: "not on the website's host" }); continue; }
    if (!pages.has(c.source_url)) {
      u.searchParams.set("seo_verify", String(Date.now()));
      try {
        const res = await ctx.fetch(u, { headers: { "user-agent": "TopTierSEO-Dashboard/1.0", "cache-control": "no-cache" }, redirect: "manual",
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) });
        pages.set(c.source_url, res.status === 200 ? await res.text() : null);
      } catch { pages.set(c.source_url, null); }
    }
    const html = pages.get(c.source_url);
    if (!html) { allOk = false; results.push({ url: c.source_url, anchor: c.anchor, error: "page could not be loaded" }); continue; }
    const live = checkLiveLink(html, c);
    const raw = visibleMarkup(html);
    if (raw.length) {
      return fail(cr, `Link markup is visible as text on ${c.source_path} (${raw[0]}). Revert the pull request or fix the page template.`);
    }
    allOk &&= live.ok;
    results.push({ url: c.source_url, anchor: c.anchor, target: c.target_path, ok: live.ok });
  }
  const now = new Date().toISOString();
  const lastCheck = { ...(cr.last_check ?? {}), results };
  if (allOk) {
    counts.verified++;
    if (!ctx.dryRun) await ctx.db.from("internal_link_suggestions").update({ status: "done" }).in("id", [...appliedIds]);
    return update(cr, { status: "verified", verified_at: now, last_check_at: now, last_check: lastCheck, status_note: `All ${toCheck.length} link(s) are live` }, "change_request.verified");
  }
  await update(cr, { last_check_at: now, last_check: lastCheck });
  const mergedAt = cr.merged_at ? new Date(cr.merged_at).getTime() : ctx.now().getTime();
  if (ctx.now().getTime() - mergedAt > VERIFY_WINDOW_MS) return fail(cr, "Some links are still not on the live pages 48 hours after the merge. Check the deploy on Hostinger.");
  counts.waiting++;
}

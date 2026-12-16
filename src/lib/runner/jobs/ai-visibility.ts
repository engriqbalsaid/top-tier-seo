import { AiConfigError, assertBudget, BudgetExceededError, claudeClient, recordAiUsage } from "@/lib/ai/claude";
import { analyzeAnswer, askWithSearch, hasBusinessSchema, robotsAiAccess, type Brand, type Competitor } from "@/lib/ai/visibility";
import { assignPromptTargets, promptStatuses, STATUS_LABEL } from "@/lib/ai/visibility-targets";
import type { TaskContext, TaskHandler } from "../tasks";
import { loadSettings, numParam } from "./common";

const BRAND_NAMES = ["Top Tier Technical Services", "Top Tier Technical", "TopTier", "Top Tier", "توب تير"];

/** The website's AI readiness: llms.txt, AI crawler rules in robots.txt, business structured data on the home pages. */
async function readiness(ctx: TaskContext, origin: string) {
  const get = async (path: string) => {
    try {
      const res = await ctx.fetch(new URL(path, origin), { redirect: "follow", signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]),
        headers: { "user-agent": "TopTierSEO-Dashboard/1.0" } });
      return { status: res.status, text: res.ok ? (await res.text()).slice(0, 200_000) : "" };
    } catch (e) {
      return { status: 0, text: "", error: (e as Error).message };
    }
  };
  const [llms, robots] = await Promise.all([get("/llms.txt"), get("/robots.txt")]);
  const { data: homes } = await ctx.db.from("seo_pages").select("id, path").in("path", ["/", "/ar"]);
  const homeTypes: Record<string, string[]> = {};
  for (const h of (homes ?? []) as { id: string; path: string }[]) {
    const { data: a } = await ctx.db.from("page_audits").select("schema_types").eq("page_id", h.id).order("audited_at", { ascending: false }).limit(1).maybeSingle();
    homeTypes[h.path] = (a?.schema_types as string[] | undefined) ?? [];
  }
  const allTypes = Object.values(homeTypes).flat();
  return {
    llms_txt: { status: llms.status, bytes: llms.text.length, has_title: /^#\s+\S/m.test(llms.text), ...("error" in llms ? { error: llms.error } : {}) },
    robots: robots.status === 200 ? robotsAiAccess(robots.text)
      : { error: robots.status ? `robots.txt returned HTTP ${robots.status}` : `robots.txt could not be read${"error" in robots ? `: ${robots.error}` : ""}` },
    schema: { home_types: homeTypes, has_business: hasBusinessSchema(allTypes), audited: Object.keys(homeTypes).length > 0 && allTypes.length > 0 },
  };
}

/**
 * Weekly: asks every active tracked question to Claude with web search (Dubai) and records mentions and citations;
 * also checks the website's AI readiness. Each answer costs tokens plus about $0.01 per search; the monthly AI budget
 * in Settings is checked before every question.
 */
export const aiVisibility: TaskHandler = async (ctx) => {
  const settings = await loadSettings(ctx.db, ctx.siteId);
  const site = new URL(settings.site_url);
  const errors: { step: string; message: string }[] = [];
  const counts = { questions: 0, checked: 0, mentioned: 0, cited: 0, failed: 0, searches: 0, cost_usd: 0, targets_assigned: 0, page_cited: 0, needs_work: 0, lost: 0 };

  const ready = await readiness(ctx, site.origin);
  if (!ctx.dryRun) {
    const { error } = await ctx.db.from("ai_readiness_checks").insert(ready);
    if (error) errors.push({ step: "readiness", message: error.message });
  }

  // questions: false (a Refresh button) re-checks AI readiness only, which costs nothing
  const max = ctx.params.questions === false ? 0 : numParam(ctx.params, "max_prompts", 30, 1, 200);
  const [{ data: prompts }, { data: comps }] = await Promise.all([
    max ? ctx.db.from("ai_visibility_prompts").select("id, prompt, locale").eq("active", true).order("created_at").limit(max) : Promise.resolve({ data: [] }),
    ctx.db.from("competitors").select("domain, name").eq("active", true),
  ]);
  const list = (prompts ?? []) as { id: string; prompt: string; locale: string }[];
  counts.questions = list.length;
  const brand: Brand = { domain: site.hostname.replace(/^www\./, ""), names: BRAND_NAMES };
  const competitors = (comps ?? []) as Competitor[];

  let client;
  if (max > 0) try {
    client = claudeClient(ctx.env, ctx.fetch);
  } catch (e) {
    if (!(e instanceof AiConfigError)) throw e;
    errors.push({ step: "questions", message: `${e.message}; only the AI readiness check ran` });
  }

  if (client && !ctx.dryRun) {
    let consecutive = 0;
    for (const p of list) {
      if (ctx.signal.aborted) break;
      try {
        await assertBudget(ctx.db);
      } catch (e) {
        if (e instanceof BudgetExceededError) { errors.push({ step: "budget", message: e.message }); break; }
        throw e;
      }
      let row: Record<string, unknown>;
      try {
        const r = await askWithSearch(client, p.prompt, ctx.signal);
        await recordAiUsage(ctx.db, "ai_visibility", r.tokens, r.cost);
        counts.searches += r.searches;
        counts.cost_usd += r.cost;
        if (r.stopReason === "refusal" || !r.text) throw new Error(r.stopReason === "refusal" ? "The question was declined" : "Empty answer");
        const a = analyzeAnswer(r.text, r.urls, brand, competitors);
        counts.checked++;
        consecutive = 0;
        if (a.brand_mentioned) counts.mentioned++;
        if (a.site_cited) counts.cited++;
        row = { prompt_id: p.id, model: r.model, answer: r.text.slice(0, 20_000), cited_urls: r.urls.slice(0, 50), ...a,
          searches: r.searches, cost_usd: Math.round(r.cost * 10_000) / 10_000, error: null };
      } catch (e) {
        if (ctx.signal.aborted) break;
        counts.failed++;
        consecutive++;
        if (counts.failed <= 5) errors.push({ step: "question", message: `${p.prompt.slice(0, 60)}: ${(e as Error).message}` });
        row = { prompt_id: p.id, error: (e as Error).message.slice(0, 500) };
      }
      const { error } = await ctx.db.from("ai_visibility_checks")
        .upsert({ ...row, checked_at: new Date().toISOString(), run_id: ctx.runId }, { onConflict: "prompt_id,checked_on" });
      if (error) errors.push({ step: "record", message: error.message });
      if (consecutive >= 3) { errors.push({ step: "questions", message: "Stopped after 3 failed questions in a row" }); break; }
    }
  }

  // which page should answer each question, and is it cited? Lost citations are flagged in the Activity log; the
  // nightly automation (Settings → Automation) works on those pages first.
  if (!ctx.dryRun && !ctx.signal.aborted) {
    try {
      counts.targets_assigned = (await assignPromptTargets(ctx.db)).assigned;
      for (const st of await promptStatuses(ctx.db)) {
        if (st.status === "page_cited") counts.page_cited++;
        if (st.status === "lost" || st.status === "not_cited" || st.status === "other_page") counts.needs_work++;
        if (st.status === "lost" && counts.checked > 0) {   // only when new answers came in, so a readiness-only refresh logs nothing twice
          counts.lost++;
          await ctx.db.from("activity_logs").insert({ actor_type: "system", actor_label: "AI search visibility", module: "ai_search", action: "ai_visibility.citation_lost",
            entity_type: "ai_visibility_prompt", entity_id: st.prompt_id, details: { question: st.prompt, page: st.target_path, status: STATUS_LABEL[st.status] } });
        }
      }
    } catch (e) {
      errors.push({ step: "targets", message: (e as Error).message });
    }
  }

  counts.cost_usd = Math.round(counts.cost_usd * 10_000) / 10_000;
  const blocked = Object.entries(ready.robots).filter(([, v]) => v === "blocked").map(([k]) => k);
  const summary = [
    ctx.dryRun ? `Dry run: would ask ${list.length} question(s)` : max === 0 ? "AI readiness re-checked (no questions asked)" : `${counts.checked} of ${list.length} question(s) answered`,
    counts.checked ? `mentioned in ${counts.mentioned}, site cited in ${counts.cited}` : null,
    counts.page_cited || counts.needs_work ? `right page cited for ${counts.page_cited}, ${counts.needs_work} page(s) need work${counts.lost ? ` (${counts.lost} lost their citation)` : ""}` : null,
    `llms.txt ${ready.llms_txt.status === 200 ? "present" : "missing"}`,
    blocked.length ? `robots.txt blocks ${blocked.join(", ")}` : null,
    counts.cost_usd ? `$${counts.cost_usd.toFixed(2)}` : null,
  ].filter(Boolean).join("; ");
  return {
    status: errors.length === 0 ? "succeeded" : counts.checked > 0 || !client ? "partial" : "failed",
    counts, errors, summary, costUsd: counts.cost_usd,
  };
};

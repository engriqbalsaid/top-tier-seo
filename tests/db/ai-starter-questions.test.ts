import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { freshDb } from "./harness";

let db: PGlite;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const SITE = "https://www.toptiertechservices.com";
const MIGRATION = readFileSync(path.join(process.cwd(), "supabase/migrations/20270629000001_ai_starter_questions.sql"), "utf8");
interface Row { prompt: string; locale: string; topic: string; target_path: string; target_page_id: string | null; target_method: string | null }
const starters = () => q<Row>("select prompt, locale, topic, target_path, target_page_id, target_method from public.ai_visibility_prompts where target_path is not null order by created_at, locale desc");

beforeAll(async () => { db = await freshDb(); });

describe("AI search starter questions", () => {
  it("adds 10 English and 10 Arabic questions, in matching pairs, each with a planned page in its language", async () => {
    const rows = await starters();
    expect(rows.length).toBe(20);
    expect(rows.filter((r) => r.locale === "en").length).toBe(10);
    for (const r of rows) {
      expect(r.target_path.startsWith("/ar/")).toBe(r.locale === "ar");
      if (r.locale === "ar") expect(r.prompt).toMatch(/[؀-ۿ]/);
    }
    const topics = (locale: string) => rows.filter((r) => r.locale === locale).map((r) => r.topic).sort();
    expect(topics("ar")).toEqual(topics("en"));
    expect(rows.map((r) => r.prompt)).toContain("How much does AC duct cleaning cost in Al Barari, Dubai?");
    expect(rows.map((r) => r.prompt)).toContain("What is the best villa maintenance company in Dubai?");
    // no pages in an empty inventory: nothing is linked or guessed yet
    expect(rows.every((r) => r.target_page_id === null && r.target_method === null)).toBe(true);
    // the earlier starter questions are untouched
    expect((await q<{ n: number }>("select count(*)::int n from public.ai_visibility_prompts where target_path is null"))[0].n).toBe(9);
  });

  it("links the planned page when it is already in the inventory, and running it again adds nothing", async () => {
    await q("delete from public.ai_visibility_prompts where target_path is not null");
    const [{ id }] = await q<{ id: string }>("insert into public.seo_pages (url, path, locale, page_type, in_sitemap) values ($1, $2, 'ar', 'area', true) returning id",
      [SITE + encodeURI("/ar/المناطق/تنظيف-مجاري-المكيفات-في-البراري"), "/ar/المناطق/تنظيف-مجاري-المكيفات-في-البراري"]);
    await db.exec(MIGRATION);
    await db.exec(MIGRATION);
    const rows = await starters();
    expect(rows.length).toBe(20);
    const linked = rows.filter((r) => r.target_page_id);
    expect(linked).toEqual([{ prompt: "كم سعر تنظيف مجاري المكيفات في البراري بدبي؟", locale: "ar", topic: "AC",
      target_path: "/ar/المناطق/تنظيف-مجاري-المكيفات-في-البراري", target_page_id: id, target_method: "manual" }]);
  });

  it("rejects a target path that is not a site path", async () => {
    await expect(q("update public.ai_visibility_prompts set target_path = 'https://evil.example/' where target_path is not null")).rejects.toThrow(/check/);
  });
});

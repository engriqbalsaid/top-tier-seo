import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { freshDb } from "./harness";

let db: PGlite;
const present = async (text: string | null, phrase: string) =>
  (await db.query<{ v: boolean }>("select public.seo_words_present($1, $2) v", [text, phrase])).rows[0].v;

beforeAll(async () => { db = await freshDb(); });

describe("word-based content checks", () => {
  it("accepts the query's words in any order, ignoring small words and Dubai", async () => {
    expect(await present("Water Heater Leaking From the Bottom? 5 Causes and Fixes in Dubai", "water heater leaking from bottom")).toBe(true);
    expect(await present("Villa Maintenance Company in Motor City", "villa maintenance dubai")).toBe(true);
    expect(await present("AC Vent & Duct Cleaning in Dubai: Free Quote", "ac vent cleaning")).toBe(true);
    expect(await present("Split AC Not Cooling but the Fan Is Running: What It Means", "split ac not cooling but fan is running")).toBe(true);
  });

  it("still flags a real gap", async () => {
    expect(await present("Property Maintenance & Repairs in Dubai | Top Tier", "top technical services")).toBe(false);
    expect(await present("Deep Cleaning Services in Mirdif", "floor cleaning mirdif")).toBe(false);
    expect(await present("AC Maintenance & Repair in Dubai", "ac repair dubai")).toBe(true);
    expect(await present(null, "ac repair")).toBe(false);
  });

  it("handles Arabic, ignoring the article ال", async () => {
    expect(await present("تصليح سخانات وجيزر في دبي | توب تير", "تصليح سخانات دبي")).toBe(true);
    expect(await present("السخان يهرب ماء من تحت؟ 5 أسباب", "السخان يهرب ماء من تحت")).toBe(true);
    expect(await present("سخان المياه يسرّب من الأسفل؟ الأسباب وماذا تفعل", "السخان يهرب ماء من تحت")).toBe(false);   // different words
  });

  it("treats Arabic spelling variants and English plurals as the same word", async () => {
    expect(await present("خدمات تركيب كاميرات المراقبة في دبي | توب تير", "تركيب كاميرات مراقبة دبى")).toBe(true);     // ى for ي
    expect(await present("أفضل شركة إصلاح سخانات", "اصلاح سخانات")).toBe(true);                                       // hamza dropped
    expect(await present("Bathroom Waterproofing Dubai: Signs and Repair", "waterproofing bathrooms")).toBe(true);
    expect(await present("Bathroom Waterproofing Dubai: Signs and Repair", "waterproofing solutions for bathrooms")).toBe(false);  // "solutions" still missing
    expect(await present("Glass and Brass Repairs", "glass repairs")).toBe(true);
  });

  it("gives the same answers on text normalised once (the faster path used by content scores)", async () => {
    const cases: [string | null, string][] = [
      ["Villa Maintenance Company in Motor City", "villa maintenance dubai"], ["Deep Cleaning Services in Mirdif", "floor cleaning mirdif"],
      ["خدمات تركيب كاميرات المراقبة في دبي", "تركيب كاميرات مراقبة دبى"], ["أفضل شركة إصلاح سخانات", "اصلاح سخانات"],
      ["Bathroom Waterproofing Dubai", "waterproofing bathrooms"], ["Glass and Brass Repairs", "glass repairs"],
      [null, "ac repair"], ["AC repair", ""], ["AC repair", "the dubai"],
    ];
    for (const [text, phrase] of cases) {
      const [{ v }] = (await db.query<{ v: boolean }>("select public.seo_terms_present(public.seo_text_norm($1), $2) v", [text, phrase])).rows;
      expect([text, phrase, v]).toEqual([text, phrase, await present(text, phrase)]);
    }
  });
});

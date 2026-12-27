import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { freshDb } from "./harness";
import { missingTerms } from "@/lib/seo/page-check";

// Page check scores the live page in TypeScript; its word rule must match the database's seo_words_present,
// which Content optimisation uses, so the two scores agree.
let db: PGlite;
beforeAll(async () => { db = await freshDb(); }, 120_000);

const CASES: [string | null, string][] = [
  ["AC Repair Dubai | Same-Day Visits", "ac repair dubai"],
  ["AC Repair Dubai | Same-Day Visits", "best ac repairs near me"],
  ["Villa Painting Services", "villa painters dubai"],
  ["Water tank cleaning and pump checks", "tank pumps"],
  ["Glass cleaning", "class cleaning"],
  ["Handyman in Dubai Marina", "handyman dubai marina"],
  ["Handyman in Dubai Marina", "plumber dubai marina"],
  ["Cleaning & maintenance (24/7)", "24/7 maintenance"],
  ["تنظيف المكيفات في دبي", "تنظيف مكيفات دبي"],
  ["إصلاح المكيفات", "اصلاح المكيفات"],
  ["صيانة الفلل", "صيانة الشقق"],
  ["دهان الفلل", "الدهان"],
  [null, "ac repair"],
  ["anything", "the best in dubai"],
];

describe("page check word rule", () => {
  it("agrees with seo_words_present on every case", async () => {
    for (const [text, phrase] of CASES) {
      const { rows } = await db.query<{ ok: boolean }>("select public.seo_words_present($1, $2) as ok", [text, phrase]);
      expect({ text, phrase, ok: missingTerms(text, phrase).length === 0 }).toEqual({ text, phrase, ok: rows[0].ok });
    }
  });
});

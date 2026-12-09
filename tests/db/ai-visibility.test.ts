import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let admin: string, editor: string, viewer: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const asUser = <T>(id: string, fn: () => Promise<T>) => as(db, "authenticated", id, fn);

beforeAll(async () => {
  db = await freshDb();
  admin = await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
});

describe("AI visibility", () => {
  it("ships starter questions in English and Arabic", async () => {
    const rows = await q<{ locale: string; n: number }>("select locale, count(*)::int n from public.ai_visibility_prompts group by locale order by locale");
    expect(rows).toEqual([{ locale: "ar", n: 13 }, { locale: "en", n: 16 }]);
  });

  it("lets editors manage questions, admins delete them, and nobody but the server write checks", async () => {
    await asUser(viewer, () => expect(q("insert into public.ai_visibility_prompts (prompt, locale) values ('Who fixes AC in JLT?', 'en')")).rejects.toThrow(/row-level security/));
    const [{ id }] = await asUser(editor, () => q<{ id: string }>("insert into public.ai_visibility_prompts (prompt, locale) values ('Who fixes AC in JLT?', 'en') returning id"));
    await asUser(editor, () => q("delete from public.ai_visibility_prompts where id = $1", [id]));
    expect((await q("select 1 from public.ai_visibility_prompts where id = $1", [id])).length).toBe(1);
    await asUser(admin, () => q("delete from public.ai_visibility_prompts where id = $1", [id]));
    expect((await q("select 1 from public.ai_visibility_prompts where id = $1", [id])).length).toBe(0);
    const [p] = await q<{ id: string }>("select id from public.ai_visibility_prompts limit 1");
    await asUser(admin, () => expect(q("insert into public.ai_visibility_checks (prompt_id) values ($1)", [p.id])).rejects.toThrow());
    await asUser(admin, () => expect(q("insert into public.ai_readiness_checks (llms_txt) values ('{}')")).rejects.toThrow());
  });

  it("summarises mention and citation rates", async () => {
    const ps = await q<{ id: string }>("select id from public.ai_visibility_prompts order by created_at limit 3");
    await as(db, "service_role", null, () => q(`insert into public.ai_visibility_checks (prompt_id, brand_mentioned, site_cited, cited_domains, competitors_mentioned, cost_usd)
      values ($1, true, true, '{toptiertechservices.com,dubizzle.com}', '{rival-ac.ae}', 0.05), ($2, false, false, '{dubizzle.com}', '{}', 0.04), ($3, true, false, '{}', '{rival-ac.ae}', 0.03)`,
      [ps[0].id, ps[1].id, ps[2].id]));
    // one check per question per day
    await as(db, "service_role", null, () => expect(q("insert into public.ai_visibility_checks (prompt_id) values ($1)", [ps[0].id])).rejects.toThrow(/ai_visibility_checks_daily/));
    const [{ v }] = await asUser(viewer, () => q<{ v: Record<string, unknown> }>("select public.ai_visibility_overview(90) v"));
    expect(v).toMatchObject({ checks: 3, mention_rate: 0.667, cite_rate: 0.333, cost_usd: 0.12,
      top_domains: [{ domain: "dubizzle.com", count: 2 }, { domain: "toptiertechservices.com", count: 1 }],
      competitors: [{ domain: "rival-ac.ae", count: 2 }] });
  });
});

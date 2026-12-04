import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string, page: string, prompt: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  page = (await q<{ id: string }>("insert into public.seo_pages (url, path, locale, page_type) values ('https://www.toptiertechservices.com/services/ac', '/services/ac', 'en', 'service') returning id"))[0].id;
  prompt = (await q<{ id: string }>("select id from public.ai_visibility_prompts where locale = 'en' limit 1"))[0].id;
});

describe("AI question target pages", () => {
  it("start empty; editors can set them, viewers cannot", async () => {
    expect(await q("select target_page_id, target_method from public.ai_visibility_prompts where id = $1", [prompt])).toEqual([{ target_page_id: null, target_method: null }]);
    await as(db, "authenticated", viewer, () => q("update public.ai_visibility_prompts set target_page_id = $2, target_method = 'manual' where id = $1", [prompt, page]));
    expect((await q<{ target_page_id: string | null }>("select target_page_id from public.ai_visibility_prompts where id = $1", [prompt]))[0].target_page_id).toBeNull();
    await as(db, "authenticated", editor, () => q("update public.ai_visibility_prompts set target_page_id = $2, target_method = 'manual' where id = $1", [prompt, page]));
    expect((await q<{ target_page_id: string }>("select target_page_id from public.ai_visibility_prompts where id = $1", [prompt]))[0].target_page_id).toBe(page);
  });
  it("rejects unknown methods and clears when the page is deleted", async () => {
    await expect(q("update public.ai_visibility_prompts set target_method = 'guess' where id = $1", [prompt])).rejects.toThrow();
    await q("delete from public.seo_pages where id = $1", [page]);
    expect((await q<{ target_page_id: string | null }>("select target_page_id from public.ai_visibility_prompts where id = $1", [prompt]))[0].target_page_id).toBeNull();
  });
});

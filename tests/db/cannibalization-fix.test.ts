import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { as, createUser, freshDb } from "./harness";

let db: PGlite;
let editor: string, viewer: string, a: string, b: string, query: string;
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

beforeAll(async () => {
  db = await freshDb();
  await createUser(db, "admin@toptier.test");
  editor = await createUser(db, "editor@toptier.test");
  viewer = await createUser(db, "viewer@toptier.test");
  await db.query("update public.profiles set role = 'editor' where id = $1", [editor]);
  await db.query("update public.profiles set role = 'viewer' where id = $1", [viewer]);
  [a, b] = (await q<{ id: string }>("insert into public.seo_pages (url, path, locale, page_type) values ('https://www.toptiertechservices.com/services/a', '/services/a', 'en', 'service'), ('https://www.toptiertechservices.com/areas/b', '/areas/b', 'en', 'service_area') returning id")).map((r) => r.id);
  query = (await q<{ id: string }>("insert into public.gsc_queries (query, locale, first_seen_on) values ('ac maintenance dubai', 'en', '2026-11-01') returning id"))[0].id;
});

describe("cannibalization fixes", () => {
  it("editors record a fix as themselves; viewers cannot, and nobody can record one for someone else", async () => {
    await as(db, "authenticated", editor, () => q("insert into public.cannibalization_fixes (query_id, primary_page_id, notes, created_by) values ($1, $2, '{done}', $3)", [query, a, editor]));
    await expect(as(db, "authenticated", viewer, () => q("insert into public.cannibalization_fixes (query_id, primary_page_id, created_by) values ($1, $2, $3)", [query, a, viewer])))
      .rejects.toThrow(/row-level security/);
    await expect(as(db, "authenticated", editor, () => q("insert into public.cannibalization_fixes (query_id, primary_page_id, created_by) values ($1, $2, $3)", [query, a, viewer])))
      .rejects.toThrow(/row-level security/);
    expect(await as(db, "authenticated", viewer, () => q("select notes from public.cannibalization_fixes"))).toEqual([{ notes: ["done"] }]);
  });

  it("lets editors (not viewers) add link suggestions, and keeps the no-self-link rule", async () => {
    await as(db, "authenticated", editor, () => q("insert into public.internal_link_suggestions (source_page_id, target_page_id, anchor_text, context) values ($1, $2, 'AC maintenance', '…regular AC maintenance for villas…')", [b, a]));
    await expect(as(db, "authenticated", viewer, () => q("insert into public.internal_link_suggestions (source_page_id, target_page_id, anchor_text) values ($1, $2, 'x y')", [a, b])))
      .rejects.toThrow(/row-level security/);
    await expect(as(db, "authenticated", editor, () => q("insert into public.internal_link_suggestions (source_page_id, target_page_id, anchor_text) values ($1, $1, 'x y')", [a])))
      .rejects.toThrow(/internal_link_suggestions_self/);
  });

  it("forgets the main page if it is deleted, keeping the record", async () => {
    await q("delete from public.seo_pages where id = $1", [a]);
    expect(await q("select primary_page_id from public.cannibalization_fixes")).toEqual([{ primary_page_id: null }]);
  });
});

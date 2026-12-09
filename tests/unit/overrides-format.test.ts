import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyOverrides, parseOverrides, serializeOverrides, type MetaChange } from "@/lib/changes/meta";

const change = (p: string, title: string): MetaChange => ({ page_id: p, path: p, url: `https://www.toptiertechservices.com${p}`, locale: "en",
  current: { title: "Old", description: "Old description" }, proposed: { title, description: `${title} description text for the page.` } }) as MetaChange;

/** git's own three-way merge of one file: the merged text (with conflict markers if any) and whether it conflicted. */
function gitMerge(base: string, ours: string, theirs: string): { text: string; conflict: boolean } {
  const dir = mkdtempSync(path.join(tmpdir(), "overrides-"));
  const f = (name: string, text: string) => { const p = path.join(dir, name); writeFileSync(p, text); return p; };
  const o = f("ours.json", ours), b = f("base.json", base), t = f("theirs.json", theirs);
  let conflict = false;
  try { execFileSync("git", ["merge-file", o, b, t], { stdio: "ignore" }); } catch { conflict = true; }
  return { text: readFileSync(o, "utf8"), conflict };
}

/** Resolving a conflict the way a person does on GitHub: "accept both changes" (drop the markers, keep both sides). */
const keepBoth = (text: string) => text.split("\n").filter((l) => !/^(<<<<<<<|=======|>>>>>>>)/.test(l)).join("\n");

describe("seo-overrides.json format", () => {
  it("writes one line per page, keys sorted, valid JSON", () => {
    const text = applyOverrides(null, [change("/b", "B title here"), change("/a", "A title here")], "r1");
    const lines = text.trimEnd().split("\n");
    expect(lines[0]).toBe("{");
    expect(lines.at(-1)).toBe("}");
    expect(lines.slice(1, -1).map((l) => l.slice(0, 8))).toEqual(['  "/a": ', ', "/b": ']);
    expect(Object.keys(JSON.parse(text))).toEqual(["/a", "/b"]);
    expect(serializeOverrides({})).toBe("{}\n");
  });

  it("reads the old multi-line format and repairs a dropped closing brace", () => {
    const broken = '{\n  "/a": {\n    "title": "A",\n    "ref": "x"\n  "/b": {\n    "title": "B",\n    "ref": "y"\n  }\n}\n';
    expect(Object.keys(parseOverrides(broken))).toEqual(["/a", "/b"]);
    expect(() => parseOverrides('{ "/a": ')).toThrow();
    expect(() => parseOverrides("[]")).toThrow(/not a JSON object/);
  });

  it("two change requests adding neighbouring pages: keeping both sides of the conflict gives valid JSON", () => {
    // This is how the file broke on the website (Dec 2026): in the old multi-line format the conflict did not
    // include the "}," closing the entries, so accepting both sides on GitHub dropped one.
    const base = applyOverrides(null, [change("/", "home page title"), change("/a", "page a title"), change("/c", "page c title")], "base");
    const merged = gitMerge(base, applyOverrides(base, [change("/b1", "new page b1")], "x"), applyOverrides(base, [change("/b2", "new page b2")], "y"));
    expect(merged.conflict).toBe(true);
    expect(Object.keys(JSON.parse(keepBoth(merged.text)))).toEqual(["/", "/a", "/b1", "/b2", "/c"]);

    // the same at the end of the file
    const atEnd = gitMerge(base, applyOverrides(base, [change("/x1", "new page x1")], "x"), applyOverrides(base, [change("/x2", "new page x2")], "y"));
    expect(atEnd.conflict).toBe(true);
    expect(Object.keys(JSON.parse(keepBoth(atEnd.text)))).toEqual(["/", "/a", "/c", "/x1", "/x2"]);

    const oldFormat = (t: string) => `${JSON.stringify(JSON.parse(t), null, 2)}\n`;
    const old = gitMerge(oldFormat(base), oldFormat(applyOverrides(base, [change("/b1", "new page b1")], "x")), oldFormat(applyOverrides(base, [change("/b2", "new page b2")], "y")));
    expect(() => JSON.parse(keepBoth(old.text))).toThrow();   // the old format breaks
  });

  it("merges of change requests stay valid, and conflicts resolved by keeping both sides stay valid", () => {
    const pages = ["/", "/a", "/c", "/e", "/g"];
    const base = applyOverrides(null, pages.map((p) => change(p, `${p} title text`)), "base");
    const edits = [
      (t: string) => applyOverrides(t, [change("/b", "new page b")], "x"),
      (t: string) => applyOverrides(t, [change("/d", "new page d")], "y"),
      (t: string) => applyOverrides(t, [change("/c", "changed page c")], "z"),
      (t: string) => applyOverrides(t, [change("/h", "new page h at the end")], "w"),
      (t: string) => applyOverrides(t, [change("/a", "changed a"), change("/f", "new f")], "v"),
    ];
    let clean = 0;
    for (const one of edits) for (const two of edits) {
      if (one === two) continue;
      const merged = gitMerge(base, one(base), two(base));
      if (!merged.conflict) clean++;
      // Not when both sides changed the same page (/a or /c): then a person must pick one.
      if (merged.conflict && merged.text.split("\n").some((l) => /^ {2}"\/(a|c)"/.test(l) && merged.text.split(l).length > 2)) continue;
      expect(() => JSON.parse(merged.conflict ? keepBoth(merged.text) : merged.text)).not.toThrow();
    }
    expect(clean).toBeGreaterThan(0);
  });
});

// robots.txt rules for one crawler (RFC 9309): the group naming our crawler wins over "*"; within a group the
// longest matching rule decides, and Allow wins a tie. "*" matches any characters and "$" anchors the end.
// Pure, so it is unit-tested; used before fetching other sites' pages.

export interface RobotsRule { allow: boolean; pattern: string }

/** The rules that apply to `agent` (case-insensitive product token, e.g. "TopTierSEO"). Empty = everything allowed. */
export function robotsRules(text: string, agent: string): RobotsRule[] {
  const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
  let current: { agents: string[]; rules: RobotsRule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && current) {
      // an empty Disallow allows everything: no rule
      if (value) current.rules.push({ allow: key === "allow", pattern: value });
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }
  // "TopTierSEO-Audit/1.0" answers to "toptierseo-audit" and "toptierseo"
  const token = agent.toLowerCase().split("/")[0].trim();
  const names = new Set([token, token.split("-")[0]]);
  const named = groups.filter((g) => g.agents.some((x) => names.has(x)));
  const chosen = named.length ? named : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules);
}

function toRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + body + (anchored ? "$" : ""));
}

/** Whether a path (with its query string) may be fetched under these rules. */
export function robotsAllows(rules: RobotsRule[], pathAndQuery: string): boolean {
  let best: RobotsRule | null = null;
  for (const r of rules) {
    if (!toRegex(r.pattern).test(pathAndQuery)) continue;
    const len = r.pattern.replace(/\*/g, "").length;
    const bestLen = best ? best.pattern.replace(/\*/g, "").length : -1;
    if (len > bestLen || (len === bestLen && r.allow && !best!.allow)) best = r;
  }
  return best ? best.allow : true;
}

import { linkProblems, type LinkChange } from "./links";
import { metaProblems, type MetaChange } from "./meta";

/** Problems that block a change request of either kind (titles/descriptions or internal links). */
export const changeProblems = (kind: string, changes: unknown): string[] =>
  kind === "internal_link" ? linkProblems(changes as LinkChange[]) : metaProblems(changes as MetaChange[]);

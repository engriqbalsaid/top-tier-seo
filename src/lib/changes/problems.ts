import { consolidateProblems, type ConsolidateChange } from "@/lib/seo/url-clusters";
import { linkProblems, type LinkChange } from "./links";
import { metaProblems, type MetaChange } from "./meta";
import type { PublishProfile } from "./profiles";

/** Problems that block a change request of any kind (titles/descriptions, internal links, URL consolidation). */
export const changeProblems = (kind: string, changes: unknown, profile?: PublishProfile): string[] =>
  kind === "internal_link" ? linkProblems(changes as LinkChange[])
  : kind === "consolidate" ? consolidateProblems(changes as ConsolidateChange[])
  : metaProblems(changes as MetaChange[], profile);

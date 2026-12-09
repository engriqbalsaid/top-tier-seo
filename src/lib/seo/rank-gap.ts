// The gap between the daily Dubai rank check (Serper, desktop, one snapshot a day) and Search Console's average
// position (actual searches, all locations, impression-weighted over the period). Both are real figures, so a
// small difference is normal; a big one usually means the keyword is searched elsewhere (other emirates, abroad),
// a different page of the site ranks, or the position moved during the period. Big mismatches are flagged.

/** Minimum Search Console impressions in the period before its average position is compared. */
export const GAP_MIN_IMPRESSIONS = 10;
/** A difference of this many positions or more is flagged as a big mismatch. */
export const GAP_BIG = 10;

export type GapKind = "tracker_lower" | "tracker_higher" | "not_found_by_tracker";

export interface RankGap {
  /** tracker rank minus Search Console position (positive: the Dubai check finds the site lower than Search Console's average) */
  diff: number | null;
  big: boolean;
  kind: GapKind | null;
  text: string;
}

export interface GapInput {
  /** latest Dubai rank, null when the check did not find the site in its depth */
  rank: number | null;
  /** whether the keyword has been checked at all */
  checked: boolean;
  /** how deep the check looks (30 = top 30) */
  depth: number;
  /** Search Console average position for the same device (desktop) when available, else all devices */
  gscPosition: number | null;
  gscImpressions: number;
}

export function rankGap(g: GapInput): RankGap | null {
  if (!g.checked || g.gscPosition == null || g.gscImpressions < GAP_MIN_IMPRESSIONS) return null;
  const gsc = Number(g.gscPosition);
  if (g.rank == null) {
    // only a mismatch when Search Console puts the site well inside the depth the tracker looks at
    if (gsc > g.depth - GAP_BIG) return null;
    return { diff: null, big: true, kind: "not_found_by_tracker",
      text: `Search Console averages #${gsc.toFixed(1)}, but the Dubai check did not find the site in the top ${g.depth}` };
  }
  const diff = Math.round((g.rank - gsc) * 10) / 10;
  const big = Math.abs(diff) >= GAP_BIG;
  if (!big) return { diff, big, kind: null, text: `Dubai #${g.rank} vs Search Console #${gsc.toFixed(1)}` };
  return {
    diff, big, kind: diff > 0 ? "tracker_lower" : "tracker_higher",
    text: diff > 0
      ? `Dubai check #${g.rank} is ${Math.abs(diff).toFixed(0)} places lower than Search Console's average #${gsc.toFixed(1)}`
      : `Dubai check #${g.rank} is ${Math.abs(diff).toFixed(0)} places higher than Search Console's average #${gsc.toFixed(1)}`,
  };
}

import type { OverviewGap } from "./work-overview-types.ts";

/** Everything missing from these sources, whether all or part of one; the same reason is given once. */
export function gapsOf(...sources: readonly { readonly gaps: readonly OverviewGap[] }[]): OverviewGap[] {
  const gaps = sources.flatMap((source) => source.gaps);
  return [...new Map(gaps.map((gap) => [JSON.stringify([gap.source, gap.projectId, gap.githubReason]), gap])).values()];
}

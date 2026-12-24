// Which problems of a pull request are new and worth waking someone for.
// Independent of the merge queue: it only looks at a head commit, its conflict state and check results.
import type { PrAlertState } from "@orca-board/contract";
import type { CheckResult } from "../adapters/github-merge-checks.ts";

export interface PrReading {
  readonly headCommit: string;
  /** `null`: not known (not computed yet). */
  readonly conflict: boolean | null;
  /** Only the checks the caller cares about. */
  readonly checks: readonly CheckResult[];
}

export interface PrProblems {
  readonly conflict: boolean;
  readonly checks: readonly CheckResult[];
}

export function presentProblems(reading: PrReading): PrProblems {
  return { conflict: reading.conflict === true, checks: reading.checks.filter((check) => check.outcome === "red") };
}

export function hasProblems(problems: PrProblems): boolean {
  return problems.conflict || problems.checks.length > 0;
}

/**
 * A problem stays reported until it is seen to be fixed (mergeable / passed) or the head commit changes;
 * unknown, rerunning and cancelled leave it as it was.
 */
export function advanceAlerts(
  previous: PrAlertState | undefined,
  reading: PrReading,
): { readonly state: PrAlertState; readonly fresh: PrProblems } {
  const same = previous?.headCommit === reading.headCommit ? previous : undefined;
  const reported = new Set(same?.redChecks ?? []);
  const present = presentProblems(reading);
  const fresh: PrProblems = {
    conflict: present.conflict && same?.conflict !== true,
    checks: present.checks.filter((check) => !reported.has(check.name)),
  };
  for (const check of reading.checks) {
    if (check.outcome === "red") reported.add(check.name);
    else if (check.outcome === "green") reported.delete(check.name);
  }
  return {
    state: {
      headCommit: reading.headCommit,
      sequence: (previous?.sequence ?? 0) + (hasProblems(fresh) ? 1 : 0),
      conflict: reading.conflict ?? same?.conflict ?? false,
      redChecks: [...reported],
    },
    fresh,
  };
}

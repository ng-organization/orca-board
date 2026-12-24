import { expect, it } from "vitest";
import type { CheckResult } from "../adapters/github-merge-checks.ts";
import { advanceAlerts, type PrReading } from "./pr-alerts.ts";

function check(outcome: CheckResult["outcome"]): CheckResult {
  return { name: "unit", conclusion: outcome.toUpperCase(), outcome, required: true };
}
function reading(fields: Partial<PrReading>): PrReading {
  return { headCommit: "a", conflict: false, checks: [], ...fields };
}

it("unknown, rerunning and cancelled do not clear what was reported; fixed does", () => {
  let state = advanceAlerts(undefined, reading({ conflict: true, checks: [check("red")] })).state;
  const unsure = advanceAlerts(state, reading({ conflict: null, checks: [check("pending")] }));
  const again = advanceAlerts(unsure.state, reading({ conflict: true, checks: [check("red")] }));
  expect(again.fresh).toEqual({ conflict: false, checks: [] });
  expect(again.state.sequence).toBe(1);

  state = advanceAlerts(again.state, reading({ checks: [check("green")] })).state;
  const broken = advanceAlerts(state, reading({ conflict: true, checks: [check("red")] }));
  expect(broken.fresh.conflict).toBe(true);
  expect(broken.fresh.checks).toHaveLength(1);
  expect(broken.state.sequence).toBe(2);
});

it("a new head commit starts over", () => {
  const { state } = advanceAlerts(undefined, reading({ conflict: true }));
  expect(advanceAlerts(state, reading({ headCommit: "b", conflict: true })).fresh.conflict).toBe(true);
});

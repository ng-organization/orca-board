import { expect, it } from "vitest";
import { extractFailedChecks, readCheckResults } from "./github-merge-checks.ts";

function run(conclusion: string | null, startedAt: string | null, event = "pull_request"): Record<string, unknown> {
  return {
    __typename: "CheckRun", name: "check", status: conclusion === null ? "QUEUED" : "COMPLETED", conclusion, startedAt,
    checkSuite: { workflowRun: { event, workflow: { name: "ci" } } }, isRequired: true,
  };
}
const OLD_RED = run("FAILURE", "2026-12-20T08:00:00Z");

function outcomes(...nodes: readonly unknown[]): readonly string[] {
  return readCheckResults(nodes).map((check) => check.outcome);
}

it.each([
  { label: "old red, new green", newer: run("SUCCESS", "2026-12-20T09:00:00Z"), outcome: "green" },
  { label: "old red, new one running", newer: run(null, "2026-12-20T09:00:00Z"), outcome: "pending" },
  { label: "old red, new one not started", newer: run(null, null), outcome: "pending" },
])("$label: only the latest run counts, in both readings", ({ newer, outcome }) => {
  for (const nodes of [[OLD_RED, newer], [newer, OLD_RED]]) {
    expect(outcomes(...nodes)).toEqual([outcome]);
    expect(extractFailedChecks(nodes)).toEqual([]);
  }
});

it("a run from another trigger does not hide a failure", () => {
  const nodes = [OLD_RED, run("SUCCESS", "2026-12-20T09:00:00Z", "push")];
  expect(outcomes(...nodes)).toEqual(["red"]);
  expect(extractFailedChecks(nodes)).toHaveLength(1);
});

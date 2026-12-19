// #889 AC1 probe in the e2e project (first of two files, so one child run has two test files to compare);
// see board-prebuilt-probe-test-fixture.ts.
import { expect, it } from "vitest";
import { expectedProbeReportPath, recordPrebuiltBoardProbe } from "./board-prebuilt-probe-test-fixture.ts";

it("#889 AC1 probe (e2e project, file A): reports the prebuilt board env and tmpdir() board artifacts when asked", () => {
  expect(recordPrebuiltBoardProbe("e2e-a")).toBe(expectedProbeReportPath("e2e-a"));
});

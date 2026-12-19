// #889 AC2 probe in the unit project; see board-prebuilt-probe-test-fixture.ts. Reads env and lists files only.
import { expect, it } from "vitest";
import { expectedProbeReportPath, recordPrebuiltBoardProbe } from "./board-prebuilt-probe-test-fixture.ts";

it("#889 AC2 probe (unit project): reports the prebuilt board env and tmpdir() board artifacts when asked", () => {
  expect(recordPrebuiltBoardProbe("unit")).toBe(expectedProbeReportPath("unit"));
});

// #889 AC2 probe in the integration project; see board-prebuilt-probe-test-fixture.ts.
import { expect, it } from "vitest";
import { expectedProbeReportPath, recordPrebuiltBoardProbe } from "./board-prebuilt-probe-test-fixture.ts";

it("#889 AC2 probe (integration project): reports the prebuilt board env and tmpdir() board artifacts when asked", () => {
  expect(recordPrebuiltBoardProbe("integration")).toBe(expectedProbeReportPath("integration"));
});

import { AgentSummarySchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { withAgentMachineReachability } from "./board-machine-registry.ts";

const REVIEWER = AgentSummarySchema.parse({
  id: "m2:t9", terminalId: "m2:t9", machineCode: "m2", machineLabel: "build-box-01", projectId: "other",
  name: "审查：导出按钮", customName: "审查：导出按钮", defaultFolderName: "demo-repo",
  pinnedAt: "2026-12-21T10:00:00.000Z", sameVendorReview: true,
  parentTerminalId: "m1:t1", roleLabel: "reviewer", groupLabel: "wg-1",
  provider: "agy", status: "working", waitingKind: null, statusSince: "2026-12-21T11:00:00.000Z",
  activity: "读这次的差别", turnSeq: 3, conversationSeq: 2, lastActivityAt: "2026-12-21T11:30:00.000Z",
  waitingOn: null, anomaly: null, instanceKey: "inst:reviewer-01",
});

it("远端电脑断开又连上：看板上这一行除了连不连得上，别的一样不丢（置顶、同家审查的标、认人用的 instanceKey 都在）", () => {
  const offline = withAgentMachineReachability(REVIEWER, false, REVIEWER.activity);
  expect(offline).toEqual({ ...REVIEWER, machineReachable: false });
  expect(withAgentMachineReachability(offline, true, REVIEWER.activity)).toMatchObject(REVIEWER);
});

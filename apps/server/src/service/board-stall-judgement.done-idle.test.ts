// #1170 「已完成待接手」只在引擎给出有效的正常结论、且它自己没有后台时显示；提示框的结论和随时查一致。
import type { AgentSummary } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import {
  MIN, NOW, SceneCore, agentOf, bootScene, iso, leadTerminal, memberTerminal, plantGroup, rosterDoc, snapshotProjects, stopScenes,
} from "./board-activity-1124-test-fixture.ts";
import { BoardActivityTracker, decorateAgentsWithActivityAndAnomaly } from "./board-activity-state.ts";
import { BoardStallJudgements, type StallRound } from "./board-stall-judgement.ts";

afterEach(stopScenes);

const IDLE: HerdrStatus = { state: "idle", app: "claude-code" };
const SINCE = NOW - 30 * MIN;
const RULE = "─".repeat(60);
const QUIET = "⏺ Done.";
/** Claude 一轮做完、挂着一条后台命令时的屏幕。 */
const PARKED = ["⏺ Waiting for CI.", "✻ Baked for 11s · done 4:14 PM · 1 shell still running", RULE, "❯ ", RULE].join("\n");

/** `screen` 给 null = 读屏失败。 */
async function bootMember(screen: string | null): Promise<ReturnType<typeof bootScene>> {
  const core = new SceneCore([leadTerminal(), { ...memberTerminal("t2", "wk-alpha", IDLE), status_ms: SINCE }]);
  const readTerminalScreen = (): Promise<unknown> => screen === null
    ? Promise.reject(new Error("read timed out"))
    : Promise.resolve({ text: screen, complete: true, how: "fake-tail", why: null });
  Object.assign(core.client, { readTerminalScreen });
  return bootScene(core, { beforeStart: (version) => { plantGroup(core, version, ["t2"], []); } });
}

it("读屏没发现后台、引擎判正常的闲着组员照旧标「已完成待接手」", async () => {
  const board = await bootMember(QUIET);
  await vi.waitFor(() => { expect(agentOf(board, "t2")["anomaly"]).toEqual({ kind: "done_idle", since: iso(SINCE) }); });
});

it("屏幕挂着后台等候、没有后台记录的闲着组员不标「已完成待接手」", async () => {
  const board = await bootMember(PARKED);
  expect(agentOf(board, "t2")["anomaly"] ?? null).toBeNull();
});

it("Claude 终端这一轮屏幕没读到，看不出有没有挂着后台，不标「已完成待接手」", async () => {
  const board = await bootMember(null);
  expect(agentOf(board, "t2")["anomaly"] ?? null).toBeNull();
});

async function memberSummary(): Promise<AgentSummary> {
  const board = await bootMember(QUIET);
  snapshotProjects(board);
  const agent = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents).find((a) => a.terminalId === "m1:t2");
  if (agent === undefined) throw new Error("no agent for m1:t2");
  return { ...agent, anomaly: null };
}

type Verdict = StallRound["verdicts"][number];

/** 对这个 AI 的一轮「正常」结论；`patch` 改其中几项。 */
function verdictFor(agent: AgentSummary, patch: Partial<Verdict> = {}): Verdict {
  return {
    terminalId: agent.terminalId, lastActivityAtMs: Date.parse(agent.statusSince), externalWait: false, reasonKind: null,
    confirmNextRound: false, eventKey: null, backgroundHold: null, hasOwnBackground: false, ...patch,
  };
}

function anomalyShown(agent: AgentSummary, verdicts: readonly Verdict[]): unknown {
  const stallJudgements = new BoardStallJudgements(20);
  stallJudgements.apply({ stallMinutes: 20, verdicts });
  const [shown] = decorateAgentsWithActivityAndAnomaly({
    agents: [agent], activityTracker: new BoardActivityTracker(), addressByAgentId: new Map(), terminalsByAddress: new Map(),
    activeMergeTasks: [], workGroupContext: { rosters: [rosterDoc("v1", ["t2"])], geminiSlotHolders: new Set() },
    stallJudgements, nowMs: NOW,
  });
  return shown?.anomaly?.kind ?? null;
}

it("没判过、结论作废、待隔一轮确认时都不标「已完成待接手」", async () => {
  const agent = await memberSummary();
  expect(anomalyShown(agent, [verdictFor(agent)]), "正常结论").toBe("done_idle");
  expect(anomalyShown(agent, []), "没判过").toBeNull();
  expect(anomalyShown(agent, [verdictFor(agent, { lastActivityAtMs: SINCE - MIN })]), "动静变了，结论作废").toBeNull();
  const pending = verdictFor(agent, { reasonKind: "lost_background_wait", confirmNextRound: true, eventKey: "lost" });
  expect(anomalyShown(agent, [pending]), "等下一轮确认").toBeNull();
});

it("终端自己报等批准、引擎从屏幕认出额度框时，看板写额度已满", async () => {
  const idle = await memberSummary();
  const agent: AgentSummary = { ...idle, status: "waiting", waitingKind: "approval" };
  expect(anomalyShown(agent, [verdictFor(agent, { reasonKind: "quota_prompt" })])).toBe("quota_exhausted");
  expect(anomalyShown(agent, [verdictFor(agent)])).toBe("approval_stuck");
});

it("定时判定不读已结束终端的屏幕", async () => {
  const core = new SceneCore([leadTerminal(), { ...memberTerminal("t2", "wk-alpha", IDLE), state: "finished" }]);
  const read: string[] = [];
  Object.assign(core.client, {
    readTerminalScreen: (params: { readonly terminal: string }) => {
      read.push(params.terminal);
      return Promise.resolve({ text: QUIET, complete: true, how: "fake-tail", why: null });
    },
  });
  await bootScene(core);
  expect(read, "活着的照读").toContain("t1");
  expect(read).not.toContain("t2");
});

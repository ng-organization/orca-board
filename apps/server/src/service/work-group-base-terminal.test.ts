// 底座 orca-base 的起和收撞在一起时：真后台（进程内）+ 假 herdr-core，把起组或收底座卡在半路上。
import { ORCA_BASE_ROLE_LABEL, ORCA_BASE_TERMINAL_NAME, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { HerdrTerminalSchema, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { SETTLE, call, okJson } from "../testing/work-groups-805-test-fixture.ts";
import {
  baseRuns, bootLaunch, createLaunchHarness, directOk, launchedNamed, runLaunchCleanups, sameTerminal, startDirect, type LaunchHarness,
} from "../testing/work-groups-start-dispatch-1127-test-fixture.ts";
import { closeBaseUnlessLaunching, holdBaseForLaunch } from "./work-group-base-terminal.ts";
import { stopLeadAndBase } from "./work-group-disband-own.ts";
import { buildReplacementLabels } from "./work-group-lead-relaunch-launch.ts";

afterEach(runLaunchCleanups);

async function liveTerminals(h: LaunchHarness): Promise<readonly string[]> {
  return (await h.launch.client.listTerminals(false)).terminals.filter((t) => t.state === "live").map((t) => t.address).sort();
}

function pause(): { readonly wait: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

it("别的组正起到一半（底座已找好、负责人还没起）时解散唯一成形的组：底座不关", async () => {
  const h = await createLaunchHarness();
  const originalRun = h.launch.dispatch.runTerminal.bind(h.launch.dispatch);
  const gate = pause();
  let reached = false;
  h.launch.dispatch.runTerminal = async (params) => {
    if (params.labels?.["orca.name"] === "lead-second") {
      reached = true;
      await gate.wait;
    }
    return originalRun(params);
  };
  const { server } = await bootLaunch(h);
  const first = directOk(await startDirect(server, { name: "lead-first" }), "start first");
  const second = startDirect(server, { name: "lead-second" });
  await vi.waitFor(() => { expect(reached).toBe(true); }, SETTLE);

  okJson(await call(server, "POST", `/work-groups/${first.groupId}/disband`, {}), "disband first");
  const base = baseRuns(h).map((run) => run.address);
  expect(await liveTerminals(h), "起到一半的组要挂在它下面").toEqual(base);

  gate.release();
  directOk(await second, "start second");
  expect(sameTerminal(launchedNamed(h, "lead-second").params.parent, base[0] ?? "")).toBe(true);
});

it("正在关底座时来了新组：等关完才让它去找底座", async () => {
  const owner = {};
  const gate = pause();
  const closing = closeBaseUnlessLaunching(owner, () => gate.wait);
  let entered = false;
  const launching = holdBaseForLaunch(owner).then((release) => { entered = true; return release; });
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
  expect(entered, "底座快没了，这时找到它就挂错了").toBe(false);

  gate.release();
  expect(await closing).toBe(true);
  const release = await launching;
  expect(await closeBaseUnlessLaunching(owner, () => Promise.resolve()), "进门以后轮到关的人让路").toBe(false);
  release();
});

const ROSTER = WorkGroupRosterDocSchema.parse({
  groupId: "wg-101-unit03", projectId: "repo:0123456789abcdef", issueNumber: 101, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t9",
  configVersion: "0".repeat(64), createdAt: "2026-12-23T00:00:00.000Z", members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
});
const terminal = (address: string, extra: Partial<HerdrTerminal>): HerdrTerminal => HerdrTerminalSchema.parse({ address, cwd: "/srv", state: "live", created_ms: 0, ...extra });
const BASE = terminal("t5", { name: ORCA_BASE_TERMINAL_NAME, labels: { "orca.role": ORCA_BASE_ROLE_LABEL } });

/** 解散收终端那一步，终端名单和花名册由这里应答；返回关了谁。 */
async function stopAfterDisband(terminals: readonly HerdrTerminal[], fail: "rosters" | "terminals" | null = null): Promise<readonly string[]> {
  const stopped: string[] = [];
  const h = await createLaunchHarness();
  await stopLeadAndBase({ herdrClient: h.launch.client, logger: createNoopLogger() }, ROSTER, { byCode: new Map(), byName: new Map() }, {
    listTerminals: () => (fail === "terminals" ? Promise.reject(new Error("list failed")) : Promise.resolve(terminals.filter((item) => !stopped.includes(item.address)))),
    readRosters: () => (fail === "rosters" ? Promise.reject(new Error("doc.get failed")) : Promise.resolve([])),
    stop: (address) => { stopped.push(address); return Promise.resolve(); },
  });
  return stopped;
}

it.each([
  { fail: null, stopped: ["t5"] },
  { fail: "rosters" as const, stopped: [] },
  { fail: "terminals" as const, stopped: [] },
])("读不到的是 $fail → 关掉 $stopped", async ({ fail, stopped }) => {
  expect(await stopAfterDisband([BASE], fail)).toEqual(stopped);
});

it("换过号的负责人解散时照样认得出是自己起的：先关他，再收底座", async () => {
  const first = { group: ROSTER.groupId, "orca.managed": "1", "orca.role": "lead", "orca.account": "old-account" };
  const relaunched = terminal("t9", { parent: "t5", labels: buildReplacementLabels(first, ROSTER, "new-account") });
  expect(await stopAfterDisband([BASE, relaunched])).toEqual(["t9", "t5"]);
});

it("起组失败以后占位放开：下一个组解散照样收掉底座", async () => {
  const h = await createLaunchHarness();
  const send = h.launch.dispatch.sendToTerminal.bind(h.launch.dispatch);
  h.launch.dispatch.sendToTerminal = () => Promise.reject(new Error("simulated send failure"));
  const { server } = await bootLaunch(h);
  expect((await startDirect(server, { name: "lead-fail" })).status).toBe(503);
  h.launch.dispatch.sendToTerminal = send;
  const second = directOk(await startDirect(server, { name: "lead-next" }), "start next");

  okJson(await call(server, "POST", `/work-groups/${second.groupId}/disband`, {}), "disband next");

  expect(await liveTerminals(h)).toEqual([]);
});

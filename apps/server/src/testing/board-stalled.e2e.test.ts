// 验收测试：看板左栏的异常标记与 watchdog.inspect 用同一套判定（决定第 123、141 条）。
// 真后台 + 假 herdr-core（终端状态、屏幕由测试给）；终端 pid 指向测试起的真进程树；静默时长按后台时钟算
//（停住门槛默认 20 分钟，后台上限默认 60 分钟）。两边都只从接口读，约定见 board-stalled-test-fixture.ts。
// 放 e2e 档：要等忙循环真的累计用掉 CPU，每次查询还要量 1 秒 CPU。
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { AgentIdSchema, type OrcaSlotsDoc } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { loadServerConfig } from "../adapters/config.ts";
import { HEAD_SHA, MERGE_PR, MERGE_PR_URL, MERGE_REMOTE, MERGE_REPO_SLUG, graphqlReply } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { StartServerOptions } from "../index.ts";
import { loadServerOrchestrationConfig } from "../server-bootstrap.ts";
import { GROUP, REPO_PROJECT_ID, iso, plantGroup } from "../service/board-activity-1124-test-fixture.ts";
import {
  FINE_BOTH, STALLED_BOTH, boardAgent, bootStalledScene, countScreenReads, readBothSides, spawnWaitCommand, stopStalledScenes,
} from "./board-stalled-test-fixture.ts";
import {
  MIN, NOW, agyAt, claudeAt, herdrStatus, spawnProcessTree, treeCpuSeconds, type ConfigOptions, type WatchdogScene,
} from "./watchdog-1168-test-fixture.ts";
import { claude, doneClaude, inspectByAddress, parkedScreen, silentClaude, sleeper, spawnTree } from "./watchdog-parked-wait-test-fixture.ts";
import { AGY_QUOTA_BOX, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";
import { adapterFor, createFakeGithub, runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await stopStalledScenes();
  await runMergeCleanups();
});

const QUIET = "⏺ Running the checks now.";
const SETTLE = { timeout: 5_000, interval: 200 } as const;
const BACKGROUND_TASK = { b1x: { state: "working", app: "claude-code", title: "Run the full test suite" } } as const;

async function cpuWarmedUp(pid: number): Promise<void> {
  await vi.waitFor(() => { expect(treeCpuSeconds(pid)).toBeGreaterThanOrEqual(1); }, { timeout: 10_000, interval: 100 });
}

/** 五种「自己后台有东西在跑」，都从 `minutes` 分钟前起没有新输出：记录、等待命令、用 CPU、挂着等候（working / done）。 */
async function backgroundScene(minutes: number) {
  const [working, done] = await Promise.all([spawnTree(claude(sleeper)), spawnTree(claude(sleeper))]);
  const busy = spawnProcessTree("busy");
  const terminals = [
    silentClaude("t2", null, minutes, { records: BACKGROUND_TASK }),
    silentClaude("t3", spawnWaitCommand(), minutes),
    agyAt("t4", { pid: busy, status_ms: NOW - minutes * MIN }),
    silentClaude("t5", working.pid, minutes),
    doneClaude("t6", done.pid, { status_ms: NOW - minutes * MIN }),
  ];
  const screens = { t2: QUIET, t3: QUIET, t4: QUIET, t5: parkedScreen(1), t6: parkedScreen(1) };
  await cpuWarmedUp(busy);
  return { terminals, screens };
}

const BACKGROUND = ["t2", "t3", "t4", "t5", "t6"] as const;
const all = <T>(value: T): Record<string, T> => Object.fromEntries(BACKGROUND.map((address) => [address, value]));

it("头一小时里：后台记录、等待命令、进程在用 CPU、挂着后台等候的，看板不标停住、巡检判正常；什么都没在跑的两边都停住", async () => {
  const scene = await backgroundScene(25);
  const { server } = await bootStalledScene({
    terminals: [...scene.terminals, claudeAt("t1", { status_ms: NOW - 25 * MIN }), claudeAt("t7", { status_ms: NOW - 10 * MIN })],
    screens: { ...scene.screens, t1: QUIET, t7: QUIET },
  });
  await expect.poll(readBothSides(server, Object.keys({ ...all(FINE_BOTH), t1: STALLED_BOTH, t7: FINE_BOTH })), { ...SETTLE, message: "静默 25 分钟" }).toEqual({ ...all(FINE_BOTH), t1: STALLED_BOTH, t7: FINE_BOTH });
});

it("自己后台的事 59 分钟没新输出两边都不算，过了 60 分钟终端没出任何新事件，看板和巡检一起变停住", async () => {
  const scene = await backgroundScene(59);
  const { server, scene: rig } = await bootStalledScene(scene);
  await expect.poll(readBothSides(server, Object.keys(all(FINE_BOTH))), { ...SETTLE, message: "59 分钟" }).toEqual(all(FINE_BOTH));
  rig.core.clock.nowMs = NOW + 2 * MIN;
  await expect.poll(readBothSides(server, Object.keys(all(STALLED_BOTH))), { ...SETTLE, message: "61 分钟" }).toEqual(all(STALLED_BOTH));
});

it("后台上限用配置 background_wait_minutes：设 30 时 25 分钟不标、31 分钟标停住", async () => {
  const { server, scene } = await bootStalledScene({
    terminals: [silentClaude("t1", null, 25, { records: BACKGROUND_TASK })], screens: { t1: QUIET },
    toml: "[limits]\nbackground_wait_minutes = 30",
  });
  await expect.poll(readBothSides(server, Object.keys({ t1: FINE_BOTH })), { ...SETTLE, message: "25 分钟，上限 30" }).toEqual({ t1: FINE_BOTH });
  scene.core.clock.nowMs = NOW + 6 * MIN;
  await expect.poll(readBothSides(server, Object.keys({ t1: STALLED_BOTH })), { ...SETTLE, message: "31 分钟，上限 30" }).toEqual({ t1: STALLED_BOTH });
});

it("改了停住门槛并重读配置，看板和巡检照新值一起变，不用重启后台", async () => {
  const { server, root } = await bootStalledScene({ terminals: [silentClaude("t1", null, 25)], screens: { t1: QUIET } });
  await expect.poll(readBothSides(server, Object.keys({ t1: STALLED_BOTH })), { ...SETTLE, message: "默认 20 分钟" }).toEqual({ t1: STALLED_BOTH });
  const configDir = join(root, "orca-home", "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "orchestration.toml"), "[limits]\nstall_minutes = 45\n", "utf8");
  await server.orchestrationHolder.reload();
  await expect.poll(readBothSides(server, Object.keys({ t1: FINE_BOTH })), { ...SETTLE, message: "改成 45 分钟" }).toEqual({ t1: FINE_BOTH });
});

it("屏幕停在批准框、额度框上的（状态还是处理中、25 分钟没动）：看板标卡在批准 / 额度已满，不标停住", async () => {
  const { server } = await bootStalledScene({
    terminals: [silentClaude("t1", null, 25), agyAt("t2", { status_ms: NOW - 25 * MIN })],
    screens: { t1: claudeBashApproval("pnpm release"), t2: AGY_QUOTA_BOX },
  });
  await expect.poll(readBothSides(server, Object.keys({
    t1: { inspect: "approval_prompt", board: "approval_stuck" },
    t2: { inspect: "quota_prompt", board: "quota_exhausted" },
  })), { ...SETTLE, message: "停在提示框上" }).toEqual({
    t1: { inspect: "approval_prompt", board: "approval_stuck" },
    t2: { inspect: "quota_prompt", board: "quota_exhausted" },
  });
});

const GEMINI_GROUP = "wg-1168-gemini";
const SLOTS: OrcaSlotsDoc = { scopes: [{ scope: "resource:m1:gemini_app", limit: 1, holders: [{ holder: "m1:t3" }], queue: [] }] };

/** 组 GROUP（负责人 m1:t1）在合并队列里等 PR、m1:t3 占着 Gemini 槽位。 */
async function plantWaits(scene: WatchdogScene, configOptions: ConfigOptions): Promise<Partial<StartServerOptions>> {
  const { version } = await loadServerOrchestrationConfig(loadServerConfig(configOptions), { configOptions });
  plantGroup(scene.core, version, [], [{
    id: `merge:${GROUP}#${String(MERGE_PR)}`, groupId: GROUP, projectId: REPO_PROJECT_ID, remote: MERGE_REMOTE, repoSlug: MERGE_REPO_SLUG,
    prNumber: MERGE_PR, prUrl: MERGE_PR_URL, headCommit: HEAD_SHA, method: "merge_queue", status: "waiting", failedChecks: [],
    enqueuedAt: iso(NOW - 90 * MIN), deadlineAt: iso(NOW + 600 * MIN),
  }]);
  scene.core.base.writeDocDirect("orca-slots", SLOTS);
  const github = createFakeGithub({ beforeMerge: [graphqlReply({ requiresMergeQueue: true, isInMergeQueue: true, rollupState: "SUCCESS" })] });
  return { githubMergeAdapter: adapterFor(github), mergePollIntervalMs: 200 };
}

it("等合并队列、等手下、等 Gemini 的过了一小时也两边都不算停住", async () => {
  const silent = { status_ms: NOW - 90 * MIN };
  const { server } = await bootStalledScene({
    terminals: [
      agyAt("t1", { ...silent, labels: { group: GROUP, "orca.role": "lead", "orca.name": "lead-merge" } }),
      agyAt("t3", { ...silent, labels: { group: GEMINI_GROUP, "orca.role": "lead", "orca.name": "lead-gemini" } }),
      agyAt("t4", { ...silent, labels: { "orca.role": "lead", "orca.name": "lead-team" } }),
      agyAt("t5", { parent: "t4" }),
      agyAt("t9", silent),
    ],
    screens: { t1: QUIET, t3: QUIET, t4: QUIET, t5: QUIET, t9: QUIET }, prepare: plantWaits,
  });
  await expect.poll(readBothSides(server, Object.keys({ t1: FINE_BOTH, t3: FINE_BOTH, t4: FINE_BOTH, t5: FINE_BOTH, t9: STALLED_BOTH })), { ...SETTLE, message: "静默 90 分钟" }).toEqual({ t1: FINE_BOTH, t3: FINE_BOTH, t4: FINE_BOTH, t5: FINE_BOTH, t9: STALLED_BOTH });
});

/**
 * 组员 t8：一轮做完、回复看过了（看板状态是空着），底下还挂着一条后台。先看过回复再拨时钟：
 * 静默时长不管从最后一次输出算还是从看过那一下算，下面两个时间点结论都一样。
 */
async function parkedReadMember() {
  const tree = await spawnTree(claude(sleeper));
  const rig = await bootStalledScene({
    terminals: [doneClaude("t8", tree.pid, { status_ms: NOW - MIN })], screens: { t8: parkedScreen(1) },
    prepare: async (scene, configOptions) => {
      const { version } = await loadServerOrchestrationConfig(loadServerConfig(configOptions), { configOptions });
      plantGroup(scene.core, version, ["t8"], []);
      return {};
    },
  });
  const { id } = await boardAgent(rig.server, "t8");
  rig.server.boardService.markAgentRead(AgentIdSchema.parse(id));
  await vi.waitFor(async () => { expect((await boardAgent(rig.server, "t8")).status).toBe("idle"); }, { timeout: 3_000, interval: 50 });
  return rig;
}

it("组员挂着后台等候（回复看过了）：头一小时不标「已完成待接手」也不标停住，满一小时两边都停住", async () => {
  const { server, scene } = await parkedReadMember();
  scene.core.clock.nowMs = NOW + 25 * MIN;
  await expect.poll(readBothSides(server, Object.keys({ t8: FINE_BOTH })), { ...SETTLE, message: "看过 25 分钟后" }).toEqual({ t8: FINE_BOTH });
  scene.core.clock.nowMs = NOW + 61 * MIN;
  await expect.poll(readBothSides(server, Object.keys({ t8: STALLED_BOTH })), { ...SETTLE, message: "看过 61 分钟后" }).toEqual({ t8: STALLED_BOTH });
});

it("后台命令少了一条（终端处理中或已 done）：看板至少看过两眼还这样才标停住，标了以后和巡检一致", async () => {
  const [workingTree, doneTree] = await Promise.all([spawnTree(claude(sleeper)), spawnTree(claude(sleeper))]);
  let reads: (address: string) => number = () => 0;
  const { server } = await bootStalledScene({
    terminals: [silentClaude("t1", workingTree.pid), doneClaude("t2", doneTree.pid)],
    prepare: (scene) => {
      reads = countScreenReads(scene, () => parkedScreen(2));
      return Promise.resolve({});
    },
  });
  // 这段只看看板：查 inspect 也会读屏幕，会把次数数多。
  const readsWhenMarked = new Map<string, number>();
  await vi.waitFor(async () => {
    await server.boardService.pollMachinesOnce();
    for (const address of ["t1", "t2"]) {
      if (!readsWhenMarked.has(address) && (await boardAgent(server, address)).anomaly === "stalled") readsWhenMarked.set(address, reads(address));
    }
    expect([...readsWhenMarked.keys()].sort(), "两个都标了停住").toEqual(["t1", "t2"]);
  }, { timeout: 8_000, interval: 50 });
  for (const [address, count] of readsWhenMarked) expect(count, `${address} 标停住时屏幕读过几次`).toBeGreaterThanOrEqual(2);
  const verdictAt = await inspectByAddress(server);
  expect([verdictAt("t1").reasonKind, verdictAt("t2").reasonKind]).toEqual(["lost_background_wait", "lost_background_wait"]);
});

it("只有头一眼条数对不上、下一眼就好了（命令刚结束）：看板从头到尾不标停住", async () => {
  const tree = await spawnTree(claude(sleeper));
  let reads: (address: string) => number = () => 0;
  const { server } = await bootStalledScene({
    terminals: [doneClaude("t1", tree.pid)],
    prepare: (scene) => {
      reads = countScreenReads(scene, (nth) => parkedScreen(nth === 1 ? 2 : 1));
      return Promise.resolve({});
    },
  });
  const seen = new Set<string | null>();
  let rounds = 0;
  // 屏幕读够 3 次，或者走满 15 轮（看板不读屏幕的话）。
  await vi.waitFor(async () => {
    await server.boardService.pollMachinesOnce();
    seen.add((await boardAgent(server, "t1")).anomaly);
    rounds += 1;
    expect(reads("t1") >= 3 || rounds >= 15).toBe(true);
  }, { timeout: 8_000, interval: 100 });
  expect([...seen]).toEqual([null]);
});

it("herdr 记录里的后台命令已经结束（done）的不算在跑：两边照旧停住", async () => {
  const { server } = await bootStalledScene({
    terminals: [silentClaude("t1", null, 25, { records: { b1x: herdrStatus("done", "claude-code") } })], screens: { t1: QUIET },
  });
  await expect.poll(readBothSides(server, Object.keys({ t1: STALLED_BOTH })), { ...SETTLE, message: "记录已 done" }).toEqual({ t1: STALLED_BOTH });
});

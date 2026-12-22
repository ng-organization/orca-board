// 验收测试：#1168 标准 2 的「疑似无输出」与两道排除条件、标准 3（埋错守卫）。
// 真后台 + 假 herdr-core；终端 pid 指向测试起的真进程树，进程树 CPU 走工人的本机实现（不注入假探针）：
//   busy = 根 sh 空闲、子 shell 忙循环（模拟 AI 底下在跑测试）；idle = 根 sh 与子 sleep 都不用 CPU。
// 静默时长按后台时钟算（status_ms 到 NOW），默认阈值 20 分钟；只经统一契约 watchdog.inspect（HTTP）读判定。
// 埋错守卫：去掉 CPU 排除 →「busy 树判 healthy」必红；去掉已知等待排除 →「等手下 / 等合并队列 / 占着 Gemini 槽位判 healthy」必红。
// 每个场景都放一个同样静默、同样空闲、什么都不等的对照终端，证明 healthy 来自排除条件，而不是没算到阈值。
// 放 e2e 档：要按条件等忙循环真的累计用掉 1 秒 CPU（不按固定时长睡），集成档 5 秒不够稳。接口约定见 watchdog-1168-test-fixture.ts 文件头。
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson, type OrcaSlotsDoc } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import { HEAD_SHA, MERGE_PR, MERGE_PR_URL, MERGE_REMOTE, MERGE_REPO_SLUG, graphqlReply } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer, StartServerOptions } from "../index.ts";
import { loadServerOrchestrationConfig } from "../server-bootstrap.ts";
import { GROUP, REPO_PROJECT_ID, iso, plantGroup } from "../service/board-activity-1124-test-fixture.ts";
import {
  MIN, NOW, agyAt, bootWatchdog, brief, claudeAt, inspectAll, spawnProcessTree, stopWatchdogScenes, treeCpuSeconds, verdictOf,
  type ConfigOptions, type WatchdogScene,
} from "./watchdog-1168-test-fixture.ts";
import { adapterFor, createFakeGithub, runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await stopWatchdogScenes();
  await runMergeCleanups();
});

const HEALTHY = { verdict: "healthy", reasonKind: null, actionKind: "none" } as const;
const SILENT_STUCK = { verdict: "stuck", reasonKind: "silent_timeout" } as const;
const QUIET = "● Ran (pnpm typecheck)\n  ⎿  done in 41s\n● Next: wire the rule table into the engine.";
const RUNNING_TESTS = "● Ran (pnpm vitest run --coverage)\n  ⎿   RUN  v5.1.1 /work/repo";
const SETTLE = { timeout: 10_000, interval: 100 } as const;

/** agy 终端：working，`minutes` 分钟前起再没有任何输出 / 活动，pid 指向一棵真进程树。 */
const silentAgy = (address: string, pid: number, minutes: number, patch: Parameters<typeof agyAt>[1] = {}) =>
  agyAt(address, { pid, status_ms: NOW - minutes * MIN, ...patch });
/** 起它们的负责人 t9（1 分钟前刚有动静）。 */
const LEAD = claudeAt("t9", { labels: { "orca.role": "lead", "orca.name": "lead-1168" } });

/** 按条件等：忙循环那棵树真的累计用掉了 1 秒 CPU。 */
async function cpuWarmedUp(pid: number): Promise<void> {
  await vi.waitFor(() => { expect(treeCpuSeconds(pid), "busy 进程树累计 CPU 秒数").toBeGreaterThanOrEqual(1); }, SETTLE);
}

it("#1168 标准2/3：working、25 分钟无输出——进程树在用 CPU（子进程在跑测试）判 healthy；同样静默但进程树空闲、什么都不等判 stuck silent_timeout，证据带屏幕尾行、静默分钟数、CPU 摘要、在等什么", async () => {
  const busy = spawnProcessTree("busy");
  const idle = spawnProcessTree("idle");
  const { server } = await bootWatchdog({
    terminals: [LEAD, silentAgy("t1", busy, 25, { parent: "t9" }), silentAgy("t2", idle, 25, { parent: "t9" })],
    screens: { t1: RUNNING_TESTS, t2: QUIET },
  });
  await cpuWarmedUp(busy);
  const out = await inspectAll(server);
  const running = verdictOf(out, "t1");
  expect(brief(running), "底下子进程在用 CPU，不算卡住（去掉 CPU 排除此处必红）").toEqual(HEALTHY);
  expect(running.evidence.cpuActive).toBe(true);
  const quiet = verdictOf(out, "t2");
  expect(brief(quiet)).toEqual({ ...SILENT_STUCK, actionKind: "escalate_parent" });
  expect({ silentMinutes: quiet.evidence.silentMinutes, cpuActive: quiet.evidence.cpuActive, waitingOn: quiet.evidence.waitingOn })
    .toEqual({ silentMinutes: 25, cpuActive: false, waitingOn: null });
  expect(quiet.evidence.cpuSummary.length, "CPU 摘要").toBeGreaterThan(0);
  expect(quiet.evidence.screenTailLines.join("\n"), "屏幕最后几行").toContain("Next: wire the rule table into the engine.");
});

it("#1168 标准2：working 但只静默 10 分钟（没到默认 20 分钟阈值）、进程树空闲，判 healthy", async () => {
  const { server } = await bootWatchdog({ terminals: [silentAgy("t1", spawnProcessTree("idle"), 10)], screens: { t1: QUIET } });
  expect(brief(verdictOf(await inspectAll(server), "t1"))).toEqual(HEALTHY);
});

it("#1168 配置：本机 stall_minutes = 7 时，静默 10 分钟、进程树空闲判 stuck silent_timeout（silentMinutes = 10），静默 5 分钟判 healthy", async () => {
  const { server } = await bootWatchdog({
    terminals: [silentAgy("t1", spawnProcessTree("idle"), 10), silentAgy("t2", spawnProcessTree("idle"), 5)],
    screens: { t1: QUIET, t2: QUIET }, toml: "[limits]\nstall_minutes = 7",
  });
  const out = await inspectAll(server);
  expect(out.stallMinutes).toBe(7);
  expect({ verdict: verdictOf(out, "t1").verdict, reasonKind: verdictOf(out, "t1").reasonKind, silentMinutes: verdictOf(out, "t1").evidence.silentMinutes })
    .toEqual({ ...SILENT_STUCK, silentMinutes: 10 });
  expect(brief(verdictOf(out, "t2"))).toEqual(HEALTHY);
});

it("#1168 标准2/3：working、25 分钟无输出、进程树空闲，但有在干活的子终端（等手下）判 healthy，证据 waitingOn 为 children；没有子终端的对照判 stuck", async () => {
  const { server } = await bootWatchdog({
    terminals: [
      silentAgy("t1", spawnProcessTree("idle"), 25, { labels: { "orca.role": "lead", "orca.name": "lead-wait" } }),
      agyAt("t2", { parent: "t1", labels: { "orca.role": "worker", "orca.name": "wk-busy" } }),
      silentAgy("t3", spawnProcessTree("idle"), 25),
    ],
    screens: { t1: QUIET, t2: RUNNING_TESTS, t3: QUIET },
  });
  const out = await inspectAll(server);
  const waiting = verdictOf(out, "t1");
  expect(brief(waiting), "在等手下，不算卡住（去掉已知等待排除此处必红）").toEqual(HEALTHY);
  expect(waiting.evidence.waitingOn?.kind).toBe("children");
  expect(brief(verdictOf(out, "t2")), "手下 1 分钟前刚有动静").toEqual(HEALTHY);
  expect(verdictOf(out, "t3")).toMatchObject(SILENT_STUCK);
});

const GEMINI_GROUP = "wg-1168-gemini";
const SLOTS: OrcaSlotsDoc = { scopes: [{ scope: "resource:m1:gemini_app", limit: 1, holders: [{ holder: "m1:t3" }], queue: [] }] };

/** 共享文档里放好：组 GROUP（负责人 m1:t1）在合并队列里等 PR、m1:t3 占着 Gemini 槽位；假 gh 回「PR 在合并队列里」。 */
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

const AgentsSchema = z.looseObject({
  projects: z.array(z.looseObject({ agents: z.array(z.looseObject({ terminalId: z.string(), waitingOn: z.looseObject({ kind: z.string() }).nullish() })) })),
});

/** 看板（#1097「在等什么」）眼下给 `terminalId` 算出的 waitingOn.kind。 */
async function boardWaitingKind(server: RunningServer, terminalId: string): Promise<string | null> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` } });
  const agents = parseJson(await res.text(), AgentsSchema).projects.flatMap((p) => p.agents);
  return agents.find((a) => a.terminalId === terminalId)?.waitingOn?.kind ?? null;
}

it("#1168 标准2/3：working、25 分钟无输出、进程树空闲，但组长在等合并队列、另一位组长占着 Gemini 槽位，都判 healthy；什么都不等的对照判 stuck", async () => {
  const { server } = await bootWatchdog({
    terminals: [
      silentAgy("t1", spawnProcessTree("idle"), 25, { labels: { group: GROUP, "orca.role": "lead", "orca.name": "lead-merge" } }),
      silentAgy("t3", spawnProcessTree("idle"), 25, { labels: { group: GEMINI_GROUP, "orca.role": "lead", "orca.name": "lead-gemini" } }),
      silentAgy("t4", spawnProcessTree("idle"), 25),
    ],
    screens: { t1: QUIET, t3: QUIET, t4: QUIET }, prepare: plantWaits,
  });
  await vi.waitFor(async () => {
    expect(await boardWaitingKind(server, "m1:t1"), "看板已认出 t1 在等合并队列").toBe("merge_queue");
    expect(await boardWaitingKind(server, "m1:t3"), "看板已认出 t3 占着 Gemini 槽位").toBe("children");
  }, SETTLE);
  const out = await inspectAll(server);
  const merging = verdictOf(out, "t1");
  expect(brief(merging), "在等合并队列（去掉已知等待排除此处必红）").toEqual(HEALTHY);
  expect(merging.evidence.waitingOn?.kind).toBe("merge_queue");
  const gemini = verdictOf(out, "t3");
  expect(brief(gemini), "占着 Gemini 槽位在等 Gemini（去掉已知等待排除此处必红）").toEqual(HEALTHY);
  expect(gemini.evidence.waitingOn, "证据写明在等什么").not.toBeNull();
  expect(verdictOf(out, "t4")).toMatchObject(SILENT_STUCK);
});

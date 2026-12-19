// 验收测试：#910（#746 M1c-3a）第 2 条——Gemini App 可选能力（#862 M5）接入 workGroups.spawn。
// 角色 worker 改成 invocation = "gemini_app"、ai_program = "gemini_app"（内置 builtin:gemini_app，默认设备 m1）。
// 黑盒：真后台 + 假设备（Gemini 4 项预检的探测约定见 work-groups-910-core-test-fixture.ts 文件头），
// 只看 HTTP 结果、副作用记录与 orca-slots。
//
// 测试约定：
// - 双层名额：project:<projectId>（上限 = 角色 max_concurrent_per_project）与 resource:<目标设备 herdr-core id>:gemini_app
//   [:<accountAlias>]（上限 1），两层由同一个持有者占着；派单失败时两层都不留。
// - 没有一台 macOS 过 4 项预检时直接拒派，响应里带缺的依赖（agent-desktop / gemini-task-worker）或需确认安装的提示；
//   绝不退回命令行版（不起任何 agy / claude / codex 终端）。
import { posix } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, runCleanups, slotView, startGroup, type SlotView } from "./work-groups-805-test-fixture.ts";
import { REMOTE, REMOTE_ID, spawn, spawnOk, workerBody } from "./work-groups-855-test-fixture.ts";
import {
  AGY_MODELS, binding, bootWiring, createWiringHarness, leftovers, NOTHING_LEFT, expectRejected, runWiringCleanups,
  type WiringHarness,
} from "./work-groups-910-test-fixture.ts";

afterEach(async () => {
  await runWiringCleanups();
  await runCleanups();
});

const RESOURCE = `resource:${REMOTE_ID}:gemini_app`;
const PROJECT = `project:${PROJECT_ID}`;
const CLI_BINS: ReadonlySet<string> = new Set(["agy", "claude", "codex", "agy-swap", "cswap"]);

function geminiWorker(accountAlias?: string): string {
  return [
    "[roles.worker]", 'invocation = "gemini_app"', 'ai_program = "gemini_app"', "max_concurrent_per_project = 2",
    ...(accountAlias !== undefined ? [`account_alias = "${accountAlias}"`] : []),
  ].join("\n");
}

async function bootGemini(h: WiringHarness, extra: readonly string[] = [geminiWorker()]) {
  const server = await bootWiring(h, { toml: [AGY_MODELS, ...extra].join("\n") });
  const { groupId } = await startGroup(server);
  return { server, groupId };
}

/** 起过的命令行版 AI 程序终端（含预检探测之外的一切 terminal.run）。 */
function cliRuns(h: WiringHarness): readonly string[] {
  return h.wiring.spawn.runs
    .filter((run) => CLI_BINS.has(posix.basename(run.params.argv[0] ?? "")))
    .map((run) => run.params.argv.join(" "));
}

async function slots(server: RunningServer): Promise<{ readonly resource: SlotView; readonly project: SlotView }> {
  return { resource: await slotView(server, RESOURCE), project: await slotView(server, PROJECT) };
}

it("#910 第2条：目标与候选 macOS 都没过 4 项预检（缺 agent-desktop / gemini-task-worker、锁屏）→ 直接拒派并说明缺什么、需确认安装，零副作用且绝不退回命令行", async () => {
  const h = await createWiringHarness();
  h.wiring.prepareMac(REMOTE, { agentDesktop: false, skill: false });
  h.wiring.prepareMac("m1", { agentDesktop: false, locked: true });
  const { server, groupId } = await bootGemini(h);
  const pinned = await spawn(server, groupId, workerBody({ name: "wk-gem" }));
  expectRejected(pinned, "gemini_app → box2 failing preflight", /agent-desktop/u, /gemini-task-worker|install|consent/iu);
  const unpinned = await spawn(server, groupId, workerBody({ name: "wk-gem", machine: undefined }));
  expectRejected(unpinned, "gemini_app with no target, every macOS failing preflight", /agent-desktop/u);
  expect(await leftovers(h, server), "gemini_app refused").toEqual(NOTHING_LEFT);
  expect(cliRuns(h), "never silently fall back to a CLI AI program").toEqual([]);
});

it("#910 第2条：box2 过 4 项预检 → 派单成功，在 box2 起 Gemini App 角色终端，并同时占 project:<projectId> 与 resource:<box2 设备 id>:gemini_app", async () => {
  const h = await createWiringHarness();
  h.wiring.prepareMac(REMOTE);
  const { server, groupId } = await bootGemini(h);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-gem" })), "spawn gemini_app → box2");
  expect(h.wiring.roleRuns().map((run) => run.params.on)).toEqual([REMOTE]);
  expect(cliRuns(h), "gemini_app role is not launched as a CLI AI program").toEqual([]);
  const held = await slots(server);
  expect({ resource: held.resource.holders.length, project: held.project.holders.length }).toEqual({ resource: 1, project: 1 });
  expect([...held.resource.queue, ...held.project.queue]).toEqual([]);
  expect(held.resource.holders, "both layers are held by the same spawned role").toEqual(held.project.holders);
});

it("#910 第2条：角色带 accountAlias 时 resource 名额作用域带 :<accountAlias>", async () => {
  const h = await createWiringHarness();
  h.wiring.prepareMac(REMOTE);
  const { server, groupId } = await bootGemini(h, [geminiWorker("gemini-main"), binding(REMOTE_ID, "gemini-main", "default")]);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-gem" })), "spawn gemini_app with accountAlias → box2");
  expect((await slotView(server, `${RESOURCE}:gemini-main`)).holders).toHaveLength(1);
  expect((await slotView(server, RESOURCE)).holders, "the alias-less scope stays untouched").toEqual([]);
  expect((await slotView(server, PROJECT)).holders).toHaveLength(1);
});

it("#910 第2条：同一台 macOS 已有一个 gemini_app 在跑时，第二个派单因 resource 名额已满被拒并干净回滚（不留半占的 project: 名额）", async () => {
  const h = await createWiringHarness();
  h.wiring.prepareMac(REMOTE);
  const { server, groupId } = await bootGemini(h);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-gem-1" })), "first gemini_app → box2");
  const before = await slots(server);
  const second = await spawn(server, groupId, workerBody({ name: "wk-gem-2" }));
  expectRejected(second, "second gemini_app on the same macOS", /gemini/iu);
  expect(await slots(server), "second spawn leaves no project: / resource: holder or queue entry").toEqual(before);
  expect(h.wiring.roleRuns(), "only the first role terminal was started").toHaveLength(1);
});

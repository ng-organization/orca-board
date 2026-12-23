// #1356 看板左栏越拖越晚：两台机器共 120 个 AI，每 5 秒查一轮对话文件，状态变化照样 1 秒内写出去。
// 只从外面看：假的 herdr-core 推事件，看列表和事件流里多久出现。时间全用假时钟推，造法见 board-queue-lag-test-fixture.ts。
// 远程命令只管「多久才回」，不认命令格式；命令发了几次、动静时间对不对在 board-queue-lag.integration.test.ts。
import { AgentIdSchema, TerminalIdSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN } from "./board-activity-1124-test-fixture.ts";
import { ORCA_NAME_LABEL } from "./board-helpers.ts";
import {
  BOX, DONE, LagCore, NEVER, PROMPT_MS, createLagScene, cwdOf, lagUntil, listed, runFor, startScene, stopScenes,
  twoMachines, useFakeClock, worker, type LagScene,
} from "./board-queue-lag-test-fixture.ts";

const PER_MACHINE = 60;
const T1 = AgentIdSchema.parse("m1:t1");
const T1_TERMINAL = TerminalIdSchema.parse("m1:t1");

beforeEach(useFakeClock);
afterEach(stopScenes);

/** 120 个 AI 的看板，远程读一次 `readMs`，已经跑了 `ranMs`。 */
async function busyScene(readMs: number, ranMs: number): Promise<LagScene> {
  const { terminals, files } = twoMachines(PER_MACHINE);
  const core = new LagCore([BOX], terminals);
  core.readDelayMs.set(BOX.name, readMs);
  const scene = createLagScene({ core, files });
  startScene(scene);
  await runFor(scene, ranMs);
  return scene;
}

/** 列表里和推给页面的事件里，这个 AI 都已经是 `status`。 */
function shows(scene: LagScene, id: string, status: string): boolean {
  return listed(scene, id)?.status === status &&
    scene.events.some((e) => e.kind === "agent_upserted" && e.agent.id === id && e.agent.status === status);
}

function removedFromPage(scene: LagScene, id: string): boolean {
  return listed(scene, id) === undefined && scene.events.some((e) => e.kind === "agent_removed" && e.agentId === id);
}

it.each([1, 10])("跑满 %i 分钟后，本机和另一台机器各一条状态变化，都在 1 秒内写进列表和事件流", async (minutes) => {
  const scene = await busyScene(100, minutes * MIN);
  scene.core.setStatus("t1", DONE);
  scene.core.setStatus("box/t2", DONE);
  const lagMs = await lagUntil(scene, () => shows(scene, "m1:t1", "new_reply") && shows(scene, "m2:t2", "new_reply"));
  expect(lagMs, `跑满 ${String(minutes)} 分钟后，状态晚了多少毫秒`).toBeLessThanOrEqual(PROMPT_MS);
});

it("跑满 1 分钟后，新开的 AI 1 秒内出现", async () => {
  const scene = await busyScene(100, MIN);
  scene.core.open(worker("t900"));
  scene.core.open(worker("box/t900"));
  const lagMs = await lagUntil(scene, () => shows(scene, "m1:t900", "working") && shows(scene, "m2:t900", "working"));
  expect(lagMs, "新开的晚了多少毫秒才出现").toBeLessThanOrEqual(PROMPT_MS);
});

it("跑满 1 分钟后，关掉的 AI 1 秒内拿掉", async () => {
  const scene = await busyScene(100, MIN);
  scene.core.shut("t1");
  scene.core.shut("box/t2");
  const lagMs = await lagUntil(scene, () => removedFromPage(scene, "m1:t1") && removedFromPage(scene, "m2:t2"));
  expect(lagMs, "关掉的晚了多少毫秒才拿掉").toBeLessThanOrEqual(PROMPT_MS);
});

it("跑满 1 分钟后，在终端那边改的名字 1 秒内换过来", async () => {
  const scene = await busyScene(100, MIN);
  scene.core.setLabels("box/t2", { [ORCA_NAME_LABEL]: "登录页" });
  const lagMs = await lagUntil(scene, () => listed(scene, "m2:t2")?.name === "登录页");
  expect(lagMs, "名字晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it("跑满 1 分钟后，在看板上改名 1 秒内办完", async () => {
  const scene = await busyScene(100, MIN);
  let renamed: unknown = null;
  const done = scene.board.renameAgent?.(T1, "登录页").then((result) => { renamed = result; });
  const lagMs = await lagUntil(scene, () => renamed !== null);
  expect(lagMs, "改名晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
  await done;
  expect([renamed, listed(scene, "m1:t1")?.name]).toEqual([expect.objectContaining({ ok: true }), "登录页"]);
});

it("跑满 1 分钟后，置顶 1 秒内办完", async () => {
  const scene = await busyScene(100, MIN);
  let pinned: unknown = null;
  const done = scene.board.pinTerminal?.(T1_TERMINAL, true).then((result) => { pinned = result; });
  const lagMs = await lagUntil(scene, () => pinned !== null);
  expect(lagMs, "置顶晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
  await done;
  expect(pinned).toMatchObject({ ok: true });
  expect(typeof listed(scene, "m1:t1")?.pinnedAt).toBe("string");
});

it("跑满 1 分钟后，AI 停下来等人，提醒要听的那条变化 1 秒内发出", async () => {
  const scene = await busyScene(100, MIN);
  const heard: string[] = [];
  scene.board.onAgentLifecycleChange((event) => {
    if (event.kind === "updated" && event.status === "waiting") heard.push(event.agentId);
  });
  scene.core.setStatus("box/t2", { state: "blocked", app: "claude-code", kind: "question", msg: "Which branch?" });
  const lagMs = await lagUntil(scene, () => heard.includes("m2:t2"));
  expect(lagMs, "提醒晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it.each([
  { how: "每次要 2 秒", readMs: 2_000 },
  { how: "一直不回", readMs: NEVER },
])("另一台机器的远程命令$how，两台机器的状态变化照样 1 秒内写出", async ({ readMs }) => {
  const scene = await busyScene(100, 10_000);
  scene.core.readDelayMs.set(BOX.name, readMs);
  await runFor(scene, MIN);
  scene.core.setStatus("t1", DONE);
  scene.core.setStatus("box/t2", DONE);
  const lagMs = await lagUntil(scene, () => shows(scene, "m1:t1", "new_reply") && shows(scene, "m2:t2", "new_reply"));
  expect(lagMs, "状态晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it("另一台机器断线、发出去的远程命令没了回音，本机的状态变化照样 1 秒内写出", async () => {
  const scene = await busyScene(100, MIN);
  scene.core.readDelayMs.set(BOX.name, NEVER);
  await runFor(scene, 1_000);
  scene.core.machines = [{ ...BOX, state: "unreachable" }];
  scene.core.setStatus("t1", DONE);
  const lagMs = await lagUntil(scene, () => shows(scene, "m1:t1", "new_reply"));
  expect(lagMs, "状态晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it("找对话文件一直没结果，状态变化照样 1 秒内写出", async () => {
  const scene = await busyScene(100, 10_000);
  scene.locateGate.shut(cwdOf("box/t5"));
  scene.core.open(worker("box/t901", { cwd: cwdOf("box/t5") }));
  await runFor(scene, 10_000);
  scene.core.setStatus("box/t901", DONE);
  const lagMs = await lagUntil(scene, () => shows(scene, "m2:t901", "new_reply"));
  expect(lagMs, "状态晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it("刚启动，120 个 AI 1 秒内全部列出，不等对话文件读完", async () => {
  const { terminals, files } = twoMachines(PER_MACHINE);
  const core = new LagCore([BOX], terminals);
  core.readDelayMs.set(BOX.name, 100);
  const scene = createLagScene({ core, files });
  startScene(scene);
  const count = () => scene.board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents).length;
  const lagMs = await lagUntil(scene, () => count() === 2 * PER_MACHINE);
  expect(lagMs, "列全晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it("重连时推来的整份列表，1 秒内照着更新", async () => {
  const scene = await busyScene(100, MIN);
  scene.core.terminals = scene.core.terminals
    .filter((t) => t.address !== "t3")
    .map((t) => (t.address === "box/t2" ? { ...t, status: DONE, status_ms: Date.now() } : t));
  scene.core.resync();
  const lagMs = await lagUntil(scene, () => shows(scene, "m2:t2", "new_reply") && removedFromPage(scene, "m1:t3"));
  expect(lagMs, "整份列表晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

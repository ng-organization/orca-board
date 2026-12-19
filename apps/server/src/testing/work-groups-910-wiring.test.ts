// 验收测试：#910（#746 M1c-3a）第 1 条——账号短名映射（#859 M4）接入 workGroups.spawn。
// 黑盒：真后台 + 假 herdr-core / 假设备（端口拼法见 work-groups-910-core-test-fixture.ts），只看 terminal.run 的 argv、
// 副作用记录（角色终端、投放、投放目录 / worktree）与 orca-slots。
//
// 测试约定：
// - [[account_bindings]] 的 machine_id 是目标设备的 herdr-core 设备 id：box2 → box2-core-id；本机 m1 → 事件快照里
//   localCore.id（hub-core-id），不是字面量 "m1"。
// - 命中 cswap / agy_swap 绑定时，terminal.run 的 argv 照 wrapCommandWithAccountBinding：
//   <cswap | agy-swap> run <account_ref> -- <AI 程序原参数（含 --model <角色模型>）>。
// - 目标设备没有该账号短名的绑定、或 adapter 与 AI 程序不配（cswap 只配 claude_code、agy_swap 只配 agy）时，
//   在起终端、占名额、建 worktree、投放之前就拒派，响应里说明原因。
import { afterEach, describe, expect, it } from "vitest";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import { REMOTE, REMOTE_ID, spawn, spawnOk, workerBody } from "./work-groups-855-test-fixture.ts";
import { LOCAL_CORE_ID } from "./work-groups-910-core-test-fixture.ts";
import {
  AGY_MODELS, binding, bootWiring, createWiringHarness, leftovers, NOTHING_LEFT, expectRejected, runWiringCleanups,
  type WiringHarness,
} from "./work-groups-910-test-fixture.ts";

afterEach(async () => {
  await runWiringCleanups();
  await runCleanups();
});

const AGY_WORKER = '[roles.worker]\naccount_alias = "agy-helium"\nmax_concurrent_per_project = 2';
const CLAUDE_WORKER = [
  "[roles.worker]", 'ai_program = "claude_code"', 'model = "claude-opus-5-5"', 'account_alias = "claude-ultra"',
  "max_concurrent_per_project = 2",
].join("\n");
const WORKTREE = {
  originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo",
  worktreePath: "/srv/orca/worktrees/wg-910-a", branch: "feat/910-a", baseRef: "origin/main",
};

async function spawnWith(h: WiringHarness, toml: readonly string[], body: Readonly<Record<string, unknown>>) {
  const server = await bootWiring(h, { toml: [AGY_MODELS, ...toml].join("\n") });
  const { groupId } = await startGroup(server);
  const res = await spawn(server, groupId, workerBody(body));
  return { server, res };
}

function roleArgv(h: WiringHarness): readonly string[] {
  const run = h.wiring.roleRuns()[0];
  if (run === undefined) throw new Error(`expected one role terminal.run; runs: ${JSON.stringify(h.wiring.spawn.runs)}`);
  return run.params.argv;
}

function expectWrapped(argv: readonly string[], tool: string, accountRef: string, model: string): void {
  const shown = argv.join(" ");
  expect(argv.slice(0, 3), `wrapped argv: ${shown}`).toEqual([tool, "run", accountRef]);
  const sep = argv.indexOf("--");
  expect(sep, `wrapped argv must separate the inner AI program args with "--": ${shown}`).toBeGreaterThan(2);
  const inner = argv.slice(sep + 1);
  const modelAt = inner.indexOf("--model");
  expect(modelAt, `inner args keep --model: ${shown}`).toBeGreaterThanOrEqual(0);
  expect(inner[modelAt + 1], `inner args keep the role model: ${shown}`).toBe(model);
}

describe("#910 第1条：命中绑定时把包装后的命令传进 terminal.run", () => {
  it("#910 第1条：agy 角色派往远端 box2，按 box2 的 herdr-core 设备 id 命中 agy_swap 绑定 → argv 为 agy-swap run 5 -- <agy 原参数>", async () => {
    const h = await createWiringHarness();
    const { res } = await spawnWith(h, [
      AGY_WORKER, binding(REMOTE_ID, "agy-helium", "agy_swap", "5"), binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8"),
    ], { worktree: WORKTREE });
    spawnOk(res, "spawn agy worker → box2");
    expect(h.wiring.roleRuns()[0]?.params.on).toBe(REMOTE);
    expectWrapped(roleArgv(h), "agy-swap", "5", "gemini-helium-high");
  });

  it("#910 第1条：claude_code 角色派往远端 box2 命中 cswap 绑定 → argv 为 cswap run 3 -- <claude 原参数>", async () => {
    const h = await createWiringHarness();
    const { res } = await spawnWith(h, [
      CLAUDE_WORKER, binding(REMOTE_ID, "claude-ultra", "cswap", "3"), binding(LOCAL_CORE_ID, "claude-ultra", "cswap", "9"),
    ], { worktree: WORKTREE });
    spawnOk(res, "spawn claude_code worker → box2");
    expect(h.wiring.roleRuns()[0]?.params.on).toBe(REMOTE);
    expectWrapped(roleArgv(h), "cswap", "3", "claude-opus-5-5");
  });

  it("#910 第1条：派本机 m1 时按本机真实 herdr-core 设备 id（localCore.id）查表，不按字面量 m1 → argv 为 agy-swap run 8 -- …", async () => {
    const h = await createWiringHarness();
    const { res } = await spawnWith(h, [
      AGY_WORKER, binding(REMOTE_ID, "agy-helium", "agy_swap", "5"), binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8"),
    ], { machine: "m1", name: "wk-local" });
    spawnOk(res, "spawn agy worker → m1");
    expect([undefined, "m1"]).toContain(h.wiring.roleRuns()[0]?.params.on);
    expectWrapped(roleArgv(h), "agy-swap", "8", "gemini-helium-high");
  });
});

describe("#910 第1条：缺绑定 / adapter 不配时在任何副作用前硬拒", () => {
  it("#910 第1条：目标设备 box2 没配该 accountAlias（只有本机配了）→ 拒派，原因里带账号短名与设备标识，零副作用", async () => {
    const h = await createWiringHarness();
    const { server, res } = await spawnWith(h, [
      AGY_WORKER, binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8"),
    ], { worktree: WORKTREE });
    expectRejected(res, "spawn agy worker → box2 without a box2 binding", /agy-helium/u, /box2/u);
    expect(await leftovers(h, server), "missing binding").toEqual(NOTHING_LEFT);
  });

  it.each([
    { label: "agy 角色绑了 cswap", toml: AGY_WORKER, bound: binding(REMOTE_ID, "agy-helium", "cswap", "5") },
    { label: "claude_code 角色绑了 agy_swap", toml: CLAUDE_WORKER, bound: binding(REMOTE_ID, "claude-ultra", "agy_swap", "3") },
  ])("#910 第1条：adapter 与 AI 程序不配（$label）→ 拒派并说明 adapter，零副作用", async ({ label, toml, bound }) => {
    const h = await createWiringHarness();
    const { server, res } = await spawnWith(h, [toml, bound], { worktree: WORKTREE });
    expectRejected(res, label, /cswap|agy_swap|adapter/u);
    expect(await leftovers(h, server), label).toEqual(NOTHING_LEFT);
  });
});

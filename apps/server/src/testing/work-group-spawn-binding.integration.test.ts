// 角色写的账号短名怎么落到目标设备上：按目标设备的 herdr-core 设备编号查绑定，命中就用换号工具包上命令；
// 没绑定、或换号工具跟 AI 程序不配，在起终端、占名额、建 worktree、投放文件之前就拒派。
import { afterEach, expect, it } from "vitest";
import { LOCAL_CORE_ID, REMOTE, REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { ORIGIN_URL } from "./work-group-devices-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

// 写了并发上限，起成了才会占名额；不写的话「拒派后没占名额」永远成立
const AGY_WORKER = '[roles.worker]\naccount_alias = "agy-helium"\nmax_concurrent_per_project = 2\n';
const CLAUDE_WORKER = '[roles.worker]\nai_program = "claude_code"\nmodel = "claude-opus-5-5"\naccount_alias = "claude-ultra"\nmax_concurrent_per_project = 2\n';
const ON_REMOTE = {
  machine: REMOTE,
  worktree: { originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo", worktreePath: "/srv/orca/worktrees/wg-a", branch: "feat/a", baseRef: "origin/main" },
};

async function spawnWorker(toml: readonly string[], target: Readonly<Record<string, unknown>>) {
  const env = await startMemorySpawn({ toml: toml.join("\n") });
  const res = await env.spawn(await env.startGroup(), { role: "worker", name: "wk", prompt: "Implement step 1.", ...target });
  return { env, res };
}

it.each([
  {
    name: "agy 派到远端，用远端那条", target: ON_REMOTE, on: REMOTE, model: "gemini-helium-high", wrapped: ["agy-swap", "run", "5"],
    toml: [AGY_WORKER, bindingToml(REMOTE_ID, "agy-helium", "agy_swap", "5"), bindingToml(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8")],
  },
  {
    name: "claude_code 派到远端，用远端那条", target: ON_REMOTE, on: REMOTE, model: "claude-opus-5-5", wrapped: ["cswap", "run", "3"],
    toml: [CLAUDE_WORKER, bindingToml(REMOTE_ID, "claude-ultra", "cswap", "3"), bindingToml(LOCAL_CORE_ID, "claude-ultra", "cswap", "9")],
  },
  {
    name: "agy 派到本机，用本机设备编号那条，不要求写成 m1", target: { machine: "m1" }, on: undefined, model: "gemini-helium-high", wrapped: ["agy-swap", "run", "8"],
    toml: [AGY_WORKER, bindingToml(REMOTE_ID, "agy-helium", "agy_swap", "5"), bindingToml(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8")],
  },
])("命中绑定就用换号工具起，AI 程序的参数原样留在 -- 后面：$name", async ({ toml, target, on, model, wrapped }) => {
  const { env, res } = await spawnWorker(toml, target);
  expect(res.status, res.text).toBe(200);
  expect(env.wiring.roleRuns().map((run) => run.params.on)).toEqual([on]);
  expect((await env.leftovers()).slots, "起成了就占一个名额").toHaveLength(1);
  const argv = env.wiring.roleRuns()[0]?.params.argv ?? [];
  expect(argv.slice(0, 3)).toEqual(wrapped);
  const inner = argv.slice(argv.indexOf("--") + 1);
  expect(argv.indexOf("--"), argv.join(" ")).toBeGreaterThan(2);
  expect(inner[inner.indexOf("--model") + 1], argv.join(" ")).toBe(model);
});

it.each([
  {
    name: "目标设备没绑这个号，只有本机绑了", toml: [AGY_WORKER, bindingToml(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8")],
    reasons: [/agy-helium/u, /box2/u],
  },
  { name: "agy 的角色绑了 cswap", toml: [AGY_WORKER, bindingToml(REMOTE_ID, "agy-helium", "cswap", "5")], reasons: [/adapter \\"cswap\\"/u] },
  { name: "claude_code 的角色绑了 agy_swap", toml: [CLAUDE_WORKER, bindingToml(REMOTE_ID, "claude-ultra", "agy_swap", "3")], reasons: [/adapter \\"agy_swap\\"/u] },
])("拒派并说明原因，什么都不留下：$name", async ({ toml, reasons }) => {
  const { env, res } = await spawnWorker(toml, ON_REMOTE);
  expect.soft(res.status, res.text).toBe(400);
  for (const reason of reasons) expect.soft(res.text).toMatch(reason);
  // 副作用这里不滤掉 pnpm --version：拒派要在设备核对之前
  expect.soft({ ...await env.leftovers(), sideEffects: env.wiring.sideEffects() }).toEqual({ terminals: [], sideEffects: [], slots: [] });
});

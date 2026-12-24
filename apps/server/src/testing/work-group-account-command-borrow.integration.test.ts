// 角色开了借号（allow_borrow_expiring）时，借得到的换号账号跟自己的号一样：命令第一个词对不上换号工具会起的程序，
// 清单命令和换号工具都不跑，当场报错。黑盒做法同 work-group-account-command.integration.test.ts。
import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { account } from "./work-group-account-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

const MODEL = "gemini-4-neon-high";
const SWAP_TOOL_CALL = /(?:^|[\s/'"])agy-swap(?:$|[\s'"])/u;
const MODEL_LIST_CALL = /\bmodels\b/u;

/** 自己的号走 custom（第一个词照接），能借的号走 agy_swap。 */
const TOML = [
  "[roles.worker]", 'ai_program = "agy"', `model = "${MODEL}"`, 'account_alias = "acct-own"', "allow_borrow_expiring = true",
  bindingToml("m1", "acct-own", "custom", "1", 'command = "acct-run"'),
  bindingToml("m1", "acct-lent", "agy_swap", "2", "lendable = true"),
].join("\n");

function withModelCheck(first: string) {
  return (loaded: LoadedOrchestrationConfig): LoadedOrchestrationConfig => ({
    ...loaded, aiPrograms: loaded.aiPrograms.map((entry) => (entry.id === "agy" ? { ...entry, modelCheckCommand: [first, "models"] } : entry)),
  });
}

/** 借来的号七天额度快到期、还剩很多，所以排在自己的号前面。 */
async function spawnWorker(first: string) {
  const execs: string[] = [];
  const env = await startMemorySpawn({
    toml: TOML, tables: withModelCheck(first), accounts: [account("2", [20, 6])],
    wrap: ({ client, dispatch }) => ({
      dispatch,
      client: {
        ...client,
        execOnMachine: (params) => {
          execs.push(params.argv.join(" "));
          return MODEL_LIST_CALL.test(params.argv.join(" ")) ? Promise.resolve(fakeHcExecResult({ stdout: `${MODEL}\n` })) : client.execOnMachine(params);
        },
      },
    }),
  });
  const res = await env.spawn(await env.startGroup(), { role: "worker", name: "wk", prompt: "Implement step 1.", machine: "m1" });
  return { env, res, execs };
}

it("借得到的号对不上：清单命令和换号工具都不跑，不换号，当场报错", async () => {
  const { env, res, execs } = await spawnWorker("my-tool");
  expect.soft(res.status, res.text).toBeGreaterThanOrEqual(400);
  expect.soft(res.text).toContain("model_check_command");
  expect.soft(res.text).toContain("acct-lent");
  expect.soft(res.text).toContain("my-tool");
  expect.soft(res.text, "该改的是命令，不叫人去改账号").not.toContain("Fix account_alias");
  expect.soft(execs.filter((line) => SWAP_TOOL_CALL.test(line)), "换号工具一次没叫").toEqual([]);
  expect.soft(execs.filter((line) => MODEL_LIST_CALL.test(line)), "模型清单命令一次没跑").toEqual([]);
  expect.soft(env.wiring.roleRuns(), "不建角色终端").toEqual([]);
});

it("照旧能用：命令写对时借这个号起角色", async () => {
  const { env, res } = await spawnWorker("agy");
  expect(res.status, res.text).toBe(200);
  expect(env.wiring.roleRuns().map((run) => run.params.argv.slice(0, 3))).toEqual([["agy-swap", "run", "2"]]);
});

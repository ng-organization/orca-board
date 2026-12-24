// 角色绑了换号账号时，换号工具自己决定起哪个程序（cswap 起 claude，agy-swap 起 agy）。配置里命令的第一个词对不上，
// 就不跑、不起，当场说清哪一项写错了。
// 黑盒：内存里的工作组服务 + 真的 HTTP 接口层 + 假设备。读配置那道检查由 host-runtime 的测试守；这里读完配置才改表，
// 等于一张没经过读时检查的表，起人时照样要拒。
import { join } from "node:path";
import type { AiProgramEntry } from "@orca-board/contract";
import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn, type MemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";
import { ISSUE, PROJECT } from "./work-group-memory-service-test-fixture.ts";

afterEach(closeMemorySpawns);

interface Swap {
  readonly adapter: "agy_swap" | "cswap";
  readonly program: "agy" | "claude_code";
  readonly executable: "agy" | "claude";
  readonly model: string;
}
const AGY_SWAP: Swap = { adapter: "agy_swap", program: "agy", executable: "agy", model: "gemini-4-neon-high" };
const CSWAP: Swap = { adapter: "cswap", program: "claude_code", executable: "claude", model: "claude-sonnet-5-5" };

type Item = "model_check_command" | "command";
interface Wrong {
  readonly swap: Swap;
  readonly item: Item;
  readonly word: string;
}
const BOTH_ITEMS: readonly Item[] = ["model_check_command", "command"];
const EVERY_SWAP_AND_ITEM: readonly Wrong[] = [AGY_SWAP, CSWAP].flatMap((swap) => BOTH_ITEMS.map((item) => ({ swap, item, word: "my-tool" })));
/** 程序名要整词相同，只是带着对的名字不算。 */
const LOOK_ALIKES: readonly Wrong[] = [
  { swap: AGY_SWAP, item: "model_check_command", word: "agy-helper" },
  { swap: CSWAP, item: "command", word: "my-claude" },
];
const label = ({ swap, item, word }: Wrong): string => `${swap.adapter} 的 ${item} 写成 ${word}`;
const rows = (cases: readonly Wrong[]) => cases.map((wrong) => ({ ...wrong, name: label(wrong) }));

const ALIAS = "acct-alpha";
const REF = "ref-7731";
const EXTRA_ARG = "--extra-9922";
const WRONG_DIR = "/opt/orca-wrong";
const TAIL_ARG = "--tail-6610";
const MODELS = "gemini-helium-high\ngemini-4-neon-high\nclaude-sonnet-5-5\nclaude-opus-5-5\n";
const SWAP_TOOL_CALL = /(?:^|[\s/'"])(?:agy-swap|cswap)(?:$|[\s'"])/u;
const MODEL_LIST_CALL = /\bmodels\b/u;

const binding = (swap: Swap): string => bindingToml("m1", ALIAS, swap.adapter, REF, `extra_args = ["${EXTRA_ARG}"]`);
const onAccount = (role: string, swap: Swap): string => [
  `[roles.${role}]`, `ai_program = "${swap.program}"`, `model = "${swap.model}"`, `account_alias = "${ALIAS}"`, binding(swap),
].join("\n");

/** 改读好的表里某个 AI 程序的两条命令。 */
function withCommands(program: string, patch: Partial<Pick<AiProgramEntry, "command" | "modelCheckCommand">>) {
  return (loaded: LoadedOrchestrationConfig): LoadedOrchestrationConfig => ({
    ...loaded, aiPrograms: loaded.aiPrograms.map((entry) => (entry.id === program ? { ...entry, ...patch } : entry)),
  });
}

/** 两条命令都写对，只把 `item` 那条的第一个词换掉。 */
function misconfigured({ swap, item, word }: Wrong) {
  const wrong = [`${WRONG_DIR}/${word}`, "models", TAIL_ARG];
  return withCommands(swap.program, {
    command: item === "command" ? wrong : [swap.executable],
    modelCheckCommand: item === "model_check_command" ? wrong : [swap.executable, "models"],
  });
}

/** 记下设备上跑过的每条命令；`answering` 这几个程序的模型清单照答，别的照假设备原样。 */
function recorder(...answering: readonly string[]) {
  const execs: string[] = [];
  const wrap: NonNullable<NonNullable<Parameters<typeof startMemorySpawn>[0]>["wrap"]> = ({ client, dispatch }) => ({
    dispatch,
    client: {
      ...client,
      execOnMachine: (params) => {
        execs.push(params.argv.join(" "));
        return answering.includes(params.argv[0] ?? "") ? Promise.resolve(fakeHcExecResult({ stdout: MODELS })) : client.execOnMachine(params);
      },
    },
  });
  return { execs, wrap };
}

const wholeWord = (word: string): RegExp => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, "u");

function expectNamesTheSetting(text: string, { swap, item, word }: Wrong): void {
  expect.soft(text, "哪一项配置").toMatch(wholeWord(item));
  expect.soft(text, "哪个程序").toContain(swap.program);
  expect.soft(text, "哪个账号短名").toContain(ALIAS);
  expect.soft(text, "写了什么").toContain(word);
  expect.soft(text, "应该写什么").toMatch(wholeWord(swap.executable));
  expect.soft(text, "或者改用 custom").toMatch(/\bcustom\b/u);
  for (const hidden of [WRONG_DIR, TAIL_ARG, REF, EXTRA_ARG]) expect.soft(text, "不带目录、参数和账号编号").not.toContain(hidden);
}

interface Refusal {
  readonly env: MemorySpawn;
  readonly res: { readonly status: number; readonly text: string };
  readonly execs: readonly string[];
}

function expectRefused({ env, res, execs }: Refusal, wrong: Wrong): void {
  expectNamesTheSetting(res.text, wrong);
  expect.soft(execs.filter((line) => SWAP_TOOL_CALL.test(line)), "换号工具一次没叫").toEqual([]);
  expect.soft(execs.filter((line) => MODEL_LIST_CALL.test(line)), "模型清单命令一次没跑").toEqual([]);
  expect.soft(env.wiring.spawn.runs.map((run) => run.params.argv.join(" ")).filter((argv) => SWAP_TOOL_CALL.test(argv))).toEqual([]);
  expect.soft(env.wiring.roleRuns(), "不建角色终端").toEqual([]);
}

async function spawnRole(env: MemorySpawn, role: string) {
  return env.spawn(await env.startGroup(), { role, name: "wk", prompt: "Implement step 1.", machine: "m1" });
}

it.each(rows([...EVERY_SWAP_AND_ITEM, ...LOOK_ALIKES]))("判法 1、2、4、6 起角色拒绝，清单命令和换号工具都不跑：$name", async (wrong) => {
  const { execs, wrap } = recorder("cswap");
  const env = await startMemorySpawn({ toml: onAccount("worker", wrong.swap), tables: misconfigured(wrong), wrap });
  const res = await spawnRole(env, "worker");
  expect.soft(res.status, res.text).toBeGreaterThanOrEqual(400);
  expectRefused({ env, res, execs }, wrong);
  expect.soft((await env.leftovers()).terminals, "不留半截终端").toEqual([]);
});

const WITH_SPARE = [
  "[roles.probe]", "layer = 2", 'display_name = "Probe"', 'summary = "probe"', 'charter = "Do the assigned task."', 'invocation = "cli"',
  'tool_policy = "read_only"', 'ai_program = "claude_code"', 'model = "claude-sonnet-5-5"', `account_alias = "${ALIAS}"`,
  "[roles.probe.fallbacks.spare]", "order = 1", 'ai_program = "agy"', 'model = "gemini-4-neon-high"', 'account_alias = "acct-spare"',
  binding(CSWAP), bindingToml("m1", "acct-spare", "agy_swap", "2"),
].join("\n");

it.each(rows(EVERY_SWAP_AND_ITEM.filter(({ swap }) => swap === CSWAP)))("判法 5 配了能起的备选也不换过去：$name", async (wrong) => {
  const { execs, wrap } = recorder();
  const env = await startMemorySpawn({ toml: WITH_SPARE, tables: misconfigured(wrong), wrap });
  const res = await spawnRole(env, "probe");
  expect.soft(res.status, res.text).toBeGreaterThanOrEqual(400);
  expectRefused({ env, res, execs }, wrong);
});

it.each(rows(EVERY_SWAP_AND_ITEM))("判法 4 起负责人同样拒绝：$name", async (wrong) => {
  const { execs, wrap } = recorder();
  const env = await startMemorySpawn({ toml: onAccount("lead", wrong.swap), tables: misconfigured(wrong), wrap });
  const res = await env.send("POST", "/work-groups", { projectId: PROJECT, issueNumber: ISSUE });
  expect.soft(res.status, res.text).toBeGreaterThanOrEqual(400);
  expectRefused({ env, res, execs }, wrong);
});

it.each(rows(EVERY_SWAP_AND_ITEM.filter(({ swap }) => swap === AGY_SWAP)))("判法 4 派单角色同样拒绝：$name", async (wrong) => {
  const { execs, wrap } = recorder();
  const env = await startMemorySpawn({ toml: onAccount("dispatcher", wrong.swap), tables: misconfigured(wrong), wrap });
  const res = await env.send("POST", "/work-groups/dispatch", { projectId: PROJECT, event: "Split the demo issue." });
  expect.soft(res.status, res.text).toBeGreaterThanOrEqual(400);
  expectRefused({ env, res, execs }, wrong);
});

it.each(rows(EVERY_SWAP_AND_ITEM.filter(({ swap }) => swap === CSWAP)))("判法 4 派旁活同样拒绝：$name", async (wrong) => {
  const { execs, wrap } = recorder();
  const env = await startMemorySpawn({
    toml: onAccount("researcher", wrong.swap), tables: misconfigured(wrong), wrap, stateDir: join(process.env["HOME"] ?? "/tmp", "orca-state"),
  });
  const res = await env.send("POST", "/side/start", { role: "researcher", purpose: "Compare two options", prompt: "Compare.", cwd: "/srv/orca/scratch/side" });
  expect.soft(res.status, res.text).toBeGreaterThanOrEqual(400);
  expectRefused({ env, res, execs }, wrong);
});

it.each([
  { swap: AGY_SWAP, written: "只写程序名", dir: "" }, { swap: AGY_SWAP, written: "写完整路径", dir: "/opt/x/" },
  { swap: CSWAP, written: "只写程序名", dir: "" }, { swap: CSWAP, written: "写完整路径", dir: "/opt/x/" },
])("照旧能用：$swap.adapter 的两项命令$written，清单经换号工具核对、角色起得来", async ({ swap, dir }) => {
  const { execs, wrap } = recorder("cswap");
  const commands = { command: [`${dir}${swap.executable}`], modelCheckCommand: [`${dir}${swap.executable}`, "models"] };
  const env = await startMemorySpawn({ toml: onAccount("worker", swap), tables: withCommands(swap.program, commands), wrap });
  const res = await spawnRole(env, "worker");
  expect(res.status, res.text).toBe(200);
  expect(execs.filter((line) => SWAP_TOOL_CALL.test(line) && MODEL_LIST_CALL.test(line))).toHaveLength(1);
  expect(env.wiring.roleRuns().map((run) => SWAP_TOOL_CALL.test(run.params.argv.join(" ")))).toEqual([true]);
});

it.each([AGY_SWAP])("照旧能用：起负责人和派单角色，命令写对时经换号工具起（$adapter）", async (swap) => {
  const env = await startMemorySpawn({ toml: [onAccount("lead", swap), "[roles.dispatcher]", `account_alias = "${ALIAS}"`].join("\n") });
  const lead = await env.send("POST", "/work-groups", { projectId: PROJECT, issueNumber: ISSUE });
  expect(lead.status, lead.text).toBe(200);
  const dispatch = await env.send("POST", "/work-groups/dispatch", { projectId: PROJECT, event: "Split the demo issue." });
  expect(dispatch.status, dispatch.text).toBe(200);
  // 起负责人还会先起一个垫底的终端（跑 bash），不算角色。
  expect(env.wiring.roleRuns().map((run) => run.params.argv[0]).filter((bin) => bin !== "bash")).toEqual(["agy-swap", "agy-swap"]);
});

it("照旧能用：没绑账号的角色，自己写的清单命令照跑，command 写什么都不拦", async () => {
  const { execs, wrap } = recorder();
  const commands = { command: ["my-tool"], modelCheckCommand: ["printf", "%s", AGY_SWAP.model] };
  const env = await startMemorySpawn({ tables: withCommands("agy", commands), wrap });
  const res = await spawnRole(env, "worker");
  expect(res.status, res.text).toBe(200);
  expect(execs).toContain(`printf %s ${AGY_SWAP.model}`);
  expect(env.wiring.roleRuns()).toHaveLength(1);
});

it("照旧能用：custom 换号适配，清单命令原样接在 -- 后面跑，command 写什么都不拦", async () => {
  const { execs, wrap } = recorder("acct-run");
  const toml = ["[roles.worker]", `account_alias = "${ALIAS}"`, bindingToml("m1", ALIAS, "custom", "1", 'command = "acct-run"')].join("\n");
  const commands = { command: ["my-tool"], modelCheckCommand: [`${WRONG_DIR}/my-tool`, "models"] };
  const env = await startMemorySpawn({ toml, tables: withCommands("agy", commands), wrap });
  const res = await spawnRole(env, "worker");
  expect(res.status, res.text).toBe(200);
  expect(execs).toContain(`acct-run -- ${WRONG_DIR}/my-tool models`);
  expect(env.wiring.roleRuns().map((run) => run.params.argv.slice(0, 3))).toEqual([["acct-run", "--", "agy"]]);
});

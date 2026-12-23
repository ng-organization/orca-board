// 角色写死的模型编号，目标设备上到底有没有：在那台设备上跑 AI 程序的列模型命令，照行比对；只缓存查到的。
import { AiProgramEntrySchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createTargetModelChecker } from "./work-group-model-check.ts";

const REMOTE = "devbox";
const LIST_COMMAND = ["agy", "models", "--plain"];
const AGY = AiProgramEntrySchema.parse({ id: "agy", mode: "cli", adapter: "builtin:agy", modelCheckCommand: LIST_COMMAND, modelVendorRules: { gemini: "google", claude: "anthropic" } });
const CLAUDE = AiProgramEntrySchema.parse({ id: "claude_code", mode: "cli", adapter: "builtin:claude_code", modelCheckCommand: ["claude-model-list"], modelVendorRules: { claude: "anthropic" } });
const CUSTOM = AiProgramEntrySchema.parse({ id: "local_llm", mode: "cli", adapter: "custom", command: ["local-llm"], modelVendorRules: { llama: "meta" } });
const LIST = "gemini-3-pro\ngemini-3-flash\nclaude-sonnet-4-6\n";
const PRO = { machine: REMOTE, program: AGY, model: "gemini-3-pro" };
const VERIFIED = { ok: true, verified: true };
/** 拒绝说明里要点名目标设备、AI 程序和模型编号。 */
const NAMES_ALL_THREE: unknown = expect.stringMatching(/"devbox".*"agy".*"gemini-3-pro"/u);

/** 目标设备对每次命令照 `reply` 回；`clock.now` 可以往前拨。 */
function setup(reply: (params: RemoteExecParams) => FakeHcExecOutput | Error, ttlMs = 30_000) {
  const calls: RemoteExecParams[] = [];
  const clock = { now: 0 };
  const checker = createTargetModelChecker({
    client: {
      execOnMachine: (params) => {
        calls.push(params);
        const out = reply(params);
        return out instanceof Error ? Promise.reject(out) : Promise.resolve(fakeHcExecResult(out));
      },
    },
    now: () => clock.now, ttlMs,
  });
  return { calls, clock, checker };
}

it("在目标设备上原样跑列模型命令：远端走设备名，本机走本机 herdr-core", async () => {
  const { calls, checker } = setup(() => ({ stdout: LIST }));
  expect(await checker.check(PRO)).toEqual(VERIFIED);
  expect(await checker.check({ machine: "m1", program: AGY, model: "claude-sonnet-4-6" })).toEqual(VERIFIED);
  expect(calls).toEqual([
    { machineName: REMOTE, argv: LIST_COMMAND, timeoutSeconds: 30 },
    { machineName: "m1", onLocalCore: true, argv: LIST_COMMAND, timeoutSeconds: 30 },
  ]);
});

it("时限内同设备同程序只查一次，过期重查；换设备、换程序、换列模型命令各查各的", async () => {
  const { calls, clock, checker } = setup(() => ({ stdout: LIST }));
  const altCommand = { ...AGY, modelCheckCommand: ["agy", "models", "--alt"] };
  const steps = [
    { at: 0, input: PRO, calls: 1 },
    { at: 29_000, input: PRO, calls: 1 },
    { at: 29_000, input: { ...PRO, model: "gemini-3-flash" }, calls: 1 },
    { at: 31_000, input: PRO, calls: 2 },
    { at: 31_000, input: { ...PRO, machine: "m1" }, calls: 3 },
    { at: 31_000, input: { ...PRO, program: CLAUDE, model: "claude-sonnet-4-6" }, calls: 4 },
    { at: 31_000, input: { ...PRO, program: altCommand }, calls: 5 },
  ];
  for (const [i, step] of steps.entries()) {
    clock.now = step.at;
    expect.soft(await checker.check(step.input), `第 ${String(i + 1)} 步`).toEqual(VERIFIED);
    expect.soft(calls, `第 ${String(i + 1)} 步后的查询次数`).toHaveLength(step.calls);
  }
});

it("缓存里没有的模型会重查一次，刚上新的模型不用等缓存过期", async () => {
  let stdout = "gemini-3-pro\n";
  const { calls, checker } = setup(() => ({ stdout }));
  expect(await checker.check(PRO)).toEqual(VERIFIED);
  stdout = "gemini-3-pro\ngemini-3-flash\n";
  expect(await checker.check({ ...PRO, model: "gemini-3-flash" })).toEqual(VERIFIED);
  expect(calls).toHaveLength(2);
});

const FAILURES: readonly { readonly name: string; readonly reply: FakeHcExecOutput | Error; readonly reason: string; readonly exitCode?: number }[] = [
  { name: "列表里只有前缀相近的", reply: { stdout: "gemini-3-pro-preview\ngemini-3-flash\n" }, reason: "model_not_available" },
  { name: "命令非零退出，哪怕输出里有这个模型", reply: { code: 1, stdout: LIST, stderr: "error: simulated" }, reason: "model_check_failed", exitCode: 1 },
  { name: "命令非零退出、什么都没说", reply: { code: 2 }, reason: "model_check_failed", exitCode: 2 },
  { name: "命令超时", reply: { code: null, timedOut: true, stdout: LIST }, reason: "model_check_timeout" },
  { name: "设备连不上", reply: new Error("machine_unreachable"), reason: "model_check_exec_failed" },
  { name: "列表是空的", reply: { stdout: "\n  \n" }, reason: "model_list_empty" },
  { name: "程序没装（退出码 127）", reply: { code: 127, stderr: "sh: agy: command not found\n" }, reason: "command_not_installed", exitCode: 127 },
  { name: "程序没装（ENOENT）", reply: Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }), reason: "command_not_installed" },
];

it.each(FAILURES)("拒绝并点名设备、程序、模型，而且不缓存：$name", async ({ reply, ...expected }) => {
  const { calls, checker } = setup(() => reply);
  for (const attempt of [1, 2]) expect.soft(await checker.check(PRO), `第 ${String(attempt)} 次`).toEqual({ ok: false, reason: expected.reason, message: NAMES_ALL_THREE, exitCode: expected.exitCode });
  expect(calls).toHaveLength(2);
});

it("非零退出又没有报错文字时，说明里写退出码", async () => {
  const { checker } = setup(() => ({ code: 2 }));
  expect(JSON.stringify(await checker.check(PRO))).toContain("exited with code 2");
});

it("模型编号多一个空格也不算同一个", async () => {
  const { checker } = setup(() => ({ stdout: LIST }));
  expect(await checker.check({ ...PRO, model: "gemini-3-pro " })).toMatchObject({ ok: false, reason: "model_not_available" });
});

it("程序没写列模型命令：不去设备上跑；要求核对过就拒绝，不要求就明说没核对", async () => {
  const { calls, checker } = setup(() => ({ stdout: "llama-4-70b\n" }));
  const input = { machine: REMOTE, program: CUSTOM, model: "llama-4-70b" };
  expect.soft(await checker.check({ ...input, requireVerified: true })).toMatchObject({ ok: false, reason: "no_model_check_command" });
  expect.soft(await checker.check(input)).toEqual({ ok: true, verified: false, reason: "no_model_check_command" });
  expect(calls).toEqual([]);
});

// ───────── 经换号工具逐号核对 ─────────

const FAKE_EMAIL = "leaked-swap-owner@secret-corp.invalid";
const viaSwap = (ref: string) => ["agy-swap", "run", ref, "--no-failover", "--", "models", "--plain"];
const ONE = { ...PRO, accountAlias: "agy-one", argv: viaSwap("1") };

it("同设备同程序的两个号各查各的，同一个号不重复查", async () => {
  const { calls, checker } = setup(({ argv }) => ({ stdout: argv[2] === "1" ? "gemini-3-pro\n" : "gemini-3-flash\n" }));
  expect.soft(await checker.check(ONE)).toEqual(VERIFIED);
  expect.soft(await checker.check(ONE)).toEqual(VERIFIED);
  expect.soft(await checker.check({ ...PRO, accountAlias: "agy-two", argv: viaSwap("2") })).toMatchObject({ ok: false, reason: "model_not_available" });
  expect(calls.map((call) => call.argv)).toEqual([viaSwap("1"), viaSwap("2")]);
});

it.each([
  { name: "核对失败", reply: { code: 1, stderr: `FATAL: session mismatch for ${FAKE_EMAIL} (slot=1) token_dump=abc\n` }, reason: "model_check_failed" },
  {
    name: "设备不支持账号隔离，先归好类再丢掉原文",
    reply: { code: 1, stderr: `Error: platform does not support isolated session for ${FAKE_EMAIL} token_dump=abc (account isolation unavailable)\n` },
    reason: "account_isolation_unavailable",
  },
])("换号工具的报错里有邮箱和令牌时，返回值里一个字都不带：$name", async ({ reply, reason }) => {
  const { checker } = setup(() => reply);
  const result = await checker.check(ONE);
  expect.soft(result).toMatchObject({ ok: false, reason });
  expect.soft(JSON.stringify(result)).not.toContain(FAKE_EMAIL);
  expect.soft(JSON.stringify(result)).not.toContain("token_dump=abc");
});

it("换号工具没装，归类成程序没装", async () => {
  const { checker } = setup(() => Object.assign(new Error("spawn agy-swap ENOENT"), { code: "ENOENT" }));
  expect(await checker.check(ONE)).toMatchObject({ ok: false, reason: "command_not_installed" });
});

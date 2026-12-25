// 验收测试（缺陷回归）：起角色后半段（核对模型、核对预写测试、放角色文件、起终端、登记、投递任务、回滚和清理）坏掉时，
// 返回和写进日志的字段里不带命令的原始输出、异常原文、终端屏幕上的字、设备上的家目录；但仍看得出是哪一步、退出码或原因码，
// 成不成功、算哪一类失败都不变。依据 ADR 0032 §3.7。
//
// 能从接口上看到的一律走接口（work-group-memory-spawn-test-fixture 的内存版派角色），不看中间怎么调；
// 失败归哪一类（reason）接口上看不到，直接调核对模型、核对预写测试这两个函数。
// 日志文件里有没有，由 apps/server/src/testing/work-group-late-spawn-privacy.integration.test.ts 查。
// 角色表只留主配置一条候选，免得默认备选接了手。邮箱、用户名、路径、令牌全是编的。
import { AiProgramEntrySchema, parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { failureCode } from "../../adapters/failure-code.ts";
import { fakeHcExecResult, type FakeHcExecOutput } from "../../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, HerdrTerminal } from "../../adapters/herdr-types.ts";
import type { HerdrDispatchPort } from "../../adapters/herdr-dispatch.ts";
import { sanitizeLogFields } from "../../adapters/log-sanitizer.ts";
import { REMOTE } from "../../testing/work-group-core-test-fixture.ts";
import { ORIGIN_URL } from "../../testing/work-group-devices-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn } from "../../testing/work-group-memory-spawn-test-fixture.ts";
import { createTargetModelChecker } from "../work-group-model-check.ts";
import { checkPretestsUnchanged } from "../work-group-pretests-git.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private /Users/raw-owner/Library raw-token";
/** 坏掉的命令、异常、屏幕带出来的原文，和这台设备上真实的家目录（用户名 path-owner）。 */
const PRIVATE = /raw-|path-owner|\/home\/|\/Users\//u;

type Reply = FakeHcExecOutput | Error;
const plain = new Error(`connect failed: ${RAW}`);
const offline = new HerdrRpcError(-32000, `machine is offline: ${RAW}`, { kind: "machine_offline" });
const codeOf = (err: Error): RegExp => new RegExp(`\\b${failureCode(err)}\\b`, "u");
const EXIT_73 = /\b73\b/u;
/** 每种坏法：`says` 是说明里要看得出的退出码或原因码。 */
const ON_STDERR = { how: "退非 0，原文在 stderr", reply: { code: 73, stderr: `${RAW}\n` }, says: EXIT_73 };
const ON_STDOUT = { how: "退非 0，原文只在 stdout", reply: { code: 73, stdout: `${RAW}\n` }, says: EXIT_73 };
const TIMED_OUT = { how: "超时，stderr 里有原文", reply: { code: null, timedOut: true, stderr: `${RAW}\n` }, says: /time(?:d[ -]?)?out/iu };
const THROWN = [{ how: "抛异常", err: plain }, { how: "抛异常，带已知的原因码", err: offline }]
  .map((mode) => ({ ...mode, reply: mode.err, says: codeOf(mode.err) }));
const MODES = [ON_STDERR, ON_STDOUT, TIMED_OUT, ...THROWN];
const GARBAGE: FakeHcExecOutput = { stdout: `${RAW}\n` };

interface Call {
  readonly name: "run" | "send" | "kill" | "list" | "screen" | "write" | "getDoc" | "setDoc";
  /** 文件路径、文档名或终端地址。 */
  readonly detail: string;
  /** 已经发过几次话。 */
  readonly sent: number;
}
interface Broken {
  /** 目标设备上的命令换成这个应答；返回 undefined 就照常。 */
  readonly exec?: (command: string) => Reply | undefined;
  /** 这次调用抛这个异常。 */
  readonly call?: (call: Call) => Error | undefined;
  /** 角色终端在列表里、起来那一刻看上去的样子。 */
  readonly looks?: Partial<HerdrTerminal>;
  /** 发话的应答里换掉的几项。 */
  readonly answers?: { readonly started: false };
}

let broken: Broken = {};
let sent = 0;

afterEach(async () => {
  broken = {};
  sent = 0;
  vi.useRealTimers();
  await closeMemorySpawns();
});

const settle = async <T>(name: Call["name"], detail: string, real: () => Promise<T> | undefined): Promise<T> => {
  const err = broken.call?.({ name, detail, sent });
  if (err !== undefined) throw err;
  return real() ?? Promise.reject(new Error(`fake core has no ${name}`));
};
const dressed = (terminal: HerdrTerminal): HerdrTerminal => terminal.labels["orca.role"] === undefined ? terminal : { ...terminal, ...broken.looks };

type Ports = Readonly<{ client: HerdrClientPort; dispatch: HerdrDispatchPort }>;
const breakable = ({ client, dispatch }: Ports): Ports => ({
  client: {
    ...client,
    execOnMachine: async (params) => {
      const reply = params.machineName === REMOTE ? broken.exec?.(params.argv.join(" ")) : undefined;
      if (reply instanceof Error) throw reply;
      return reply === undefined ? client.execOnMachine(params) : fakeHcExecResult(reply);
    },
    listTerminals: (all) => settle("list", "", () => client.listTerminals(all).then((listed) => ({ ...listed, terminals: listed.terminals.map(dressed) }))),
    readTerminalScreen: () => settle("screen", "", () => Promise.resolve({ text: `Welcome back\n${RAW}\nDo you trust this folder?\n`, complete: true, how: "plain" })),
    getDoc: (params) => settle("getDoc", params.name, () => client.getDoc?.(params)),
  },
  dispatch: {
    ...dispatch,
    runTerminal: (params) => settle("run", "", async () => dressed(await dispatch.runTerminal(params))),
    sendToTerminal: (params) => settle("send", params.terminal, async () => ({ ...await dispatch.sendToTerminal(params), ...broken.answers })).finally(() => { sent += 1; }),
    killTerminal: (params) => settle("kill", params.terminal, () => dispatch.killTerminal?.(params)),
    writeFile: (params) => settle("write", params.path, () => dispatch.writeFile?.(params)),
    setDoc: (params) => settle("setDoc", params.name, () => dispatch.setDoc?.(params)),
  },
});

const without = (role: string, ...fallbacks: readonly string[]): string => fallbacks.map((id) => `[roles.${role}.fallbacks.${id}]\nremove = true\n`).join("");
const ONE_CANDIDATE = `${without("worker", "sonnet_agy", "sonnet_claude_code")}${without("reviewer", "carbon_gemini_app", "neon_agy")}`;
const SCOPE = `resource:${REMOTE}:privacy`;
const TREE = { originUrl: ORIGIN_URL, repoPath: "/home/path-owner/repos/app", worktreePath: "/home/path-owner/trees/wk", branch: "feat/wk", baseRef: "origin/main" };
const WORKER = { role: "worker", machine: REMOTE, name: "wk", prompt: "Implement step 1.", worktree: TREE };
const ADDRESS = `${REMOTE}/t101`;

type Spawned = Awaited<ReturnType<typeof spawnBroken>>;

/** 先开组（给了 `peerModel` 就先起一个用它的工人），再照 `how` 弄坏，起一个角色；`logs` 是起角色期间写的日志，每条一行。 */
async function spawnBroken(how: Broken, body: Readonly<Record<string, unknown>> = WORKER, waitMs = 0, peerModel?: string) {
  const env = await startMemorySpawn({ toml: `${ONE_CANDIDATE}${peerModel === undefined ? "" : `[roles.worker]\nmodel = "${peerModel}"\n`}`, wrap: breakable });
  const groupId = await env.startGroup();
  if (peerModel !== undefined) expect(JSON.stringify(await env.spawn(groupId, WORKER)), "先起的工人").toContain('"status":200');
  const before = env.logs.length;
  broken = how;
  if (waitMs > 0) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const pending = env.spawn(groupId, body);
  if (waitMs > 0) await vi.advanceTimersByTimeAsync(waitMs);
  const { status, text } = await pending.finally(() => { broken = {}; });
  return { status, text, logs: env.logs.slice(before), runs: env.wiring.spawn.runs, core: env.core };
}

/** 先看成不成功，再看带没带原文：红在哪一句，就是哪一样不对。 */
function expectAnswer({ status, text, logs }: Spawned, expected: number, ...says: readonly RegExp[]): void {
  expect(status, text).toBe(expected);
  expect(text, "返回里带出了原文或家目录").not.toMatch(PRIVATE);
  expect(logs.join("\n"), "日志里带出了原文或家目录").not.toMatch(PRIVATE);
  for (const part of says) expect(text).toMatch(part);
}

/** 弄坏一条命令起角色，查过返回和日志，交回一共起了几个终端（先起的工人也算）。 */
async function runsAfter(part: RegExp, reply: Reply, expected: number, says: readonly RegExp[] = [], body: Readonly<Record<string, unknown>> = WORKER, peerModel?: string): Promise<number> {
  const spawned = await spawnBroken(breakExec(part, reply), body, 0, peerModel);
  expectAnswer(spawned, expected, ...says);
  return spawned.runs.length;
}

const breakExec = (part: RegExp, reply: Reply): Broken => ({ exec: (command) => part.test(command) ? reply : undefined });

it("对照：什么都没坏时起得来，任务送到一次", async () => {
  const spawned = await spawnBroken({});
  expectAnswer(spawned, 200);
  expect(spawned.core.sends.map((send) => send.text)).toEqual([WORKER.prompt]);
});

describe("放角色文件没成：起不来，说明写哪条命令、退出码或原因码", () => {
  const COMMANDS = [
    { step: "printenv PATH", part: /^printenv PATH$/u, names: /\bPATH\b/u },
    { step: "mktemp", part: /^mktemp /u, names: /\bmktemp\b/u },
    { step: "chmod 角色目录", part: /^chmod 0700 \/tmp\/orca-role\.[^/]+$/u, names: /\bchmod\b/u },
    { step: "chmod 凭证文件", part: /^chmod 0600 .*role-credential/u, names: /\bchmod\b/u },
  ];

  it.each([
    ...COMMANDS.flatMap((command) => MODES.map((mode) => ({ ...command, ...mode }))),
    { step: "mktemp", how: "退 0，但吐的是乱文字", part: /^mktemp /u, reply: GARBAGE, names: /\bmktemp\b/u, says: /./u },
    { step: "printenv PATH", how: "退 0，但是空的（我们自己写的说明还在）", part: /^printenv PATH$/u, reply: { stdout: "\n" }, names: /\bPATH\b/u, says: /./u },
  ])("$step：$how", async ({ part, reply, names, says }) => {
    expect(await runsAfter(part, reply, 503, [names, says]), "没起终端").toBe(0);
  });

  it.each(COMMANDS.filter(({ step }) => step !== "mktemp"))("$step 退 0、stdout 是乱文字：照旧起得来", async ({ part }) => {
    expect(await runsAfter(part, GARBAGE, 200)).toBe(1);
  });
});

describe("写文件、起终端、改共享文档抛异常：起不来，说明写哪一步和原因码", () => {
  const STEPS: readonly { readonly step: string; readonly names: RegExp; readonly at: (call: Call) => boolean }[] = [
    { step: "写角色文件", names: /writ|file/iu, at: ({ name }) => name === "write" },
    { step: "占名额", names: /slot/iu, at: ({ name, detail }) => name === "setDoc" && detail === "orca-slots" },
    { step: "起终端", names: /terminal/iu, at: ({ name }) => name === "run" },
    { step: "登记花名册", names: /roster|member|regist/iu, at: ({ name, detail }) => name === "setDoc" && detail.startsWith("owg-") },
  ];

  it.each(STEPS.flatMap((step) => THROWN.map((mode) => ({ ...step, ...mode }))))("$step：$how", async ({ at, names, err, says }) => {
    // 只坏第一次：后面撤的时候照常，说明里就不会因为「没撤干净」碰巧提到同一个词。
    const hits: Call[] = [];
    const spawned = await spawnBroken({ call: (call) => at(call) && hits.push(call) === 1 ? err : undefined }, { ...WORKER, slotScopes: [SCOPE] });
    expectAnswer(spawned, 503, names, says);
    expect(spawned.core.sends, "任务没发").toEqual([]);
  });
});

describe("核对模型没成", () => {
  const AGY = AiProgramEntrySchema.parse({ id: "agy", mode: "cli", adapter: "builtin:agy", modelCheckCommand: ["agy", "models"], modelVendorRules: { gemini: "google" } });
  const answering = (reply: Reply) => ({ execOnMachine: () => reply instanceof Error ? Promise.reject(reply) : Promise.resolve(fakeHcExecResult(reply)) });
  const check = (reply: Reply) => createTargetModelChecker({ client: answering(reply), now: () => 0 }).check({ machine: REMOTE, program: AGY, model: "gemini-helium-high" });
  const enoent = Object.assign(new Error(`spawn /home/raw-owner/bin/agy ENOENT ${RAW}`), { code: "ENOENT" });

  it.each<{ readonly name: string; readonly reply: Reply; readonly reason: string; readonly says?: RegExp }>([
    { name: ON_STDERR.how, reply: ON_STDERR.reply, reason: "model_check_failed", says: EXIT_73 },
    { name: ON_STDOUT.how, reply: ON_STDOUT.reply, reason: "model_check_failed", says: EXIT_73 },
    { name: TIMED_OUT.how, reply: TIMED_OUT.reply, reason: "model_check_timeout", says: TIMED_OUT.says },
    ...THROWN.map(({ how, err, says }) => ({ name: how, reply: err, reason: "model_check_exec_failed", says })),
    { name: "正常输出夹着原文，没有这个模型", reply: GARBAGE, reason: "model_not_available" },
    { name: "没装：退出码 127", reply: { code: 127, stderr: RAW }, reason: "command_not_installed" },
    { name: "没装：别的退出码，stderr 写着 command not found", reply: { code: 1, stderr: `${RAW}: command not found` }, reason: "command_not_installed" },
    { name: "没装：异常带 ENOENT 码", reply: enoent, reason: "command_not_installed" },
    { name: "没装：异常只在原文里写着 ENOENT", reply: new Error(`spawn agy ENOENT ${RAW}`), reason: "command_not_installed" },
  ])("归哪一类跟原来一样，说明点名设备、程序、模型：$name", async ({ reply, reason, says = /./u }) => {
    const result = await check(reply);
    expect(result).toMatchObject({ ok: false, reason });
    const message = "message" in result ? result.message : "";
    expect(message, "说明里带出了原文").not.toMatch(PRIVATE);
    for (const part of [REMOTE, "agy", "gemini-helium-high"]) expect(message).toContain(part);
    expect(message).toMatch(says);
  });

  const REVIEWER = { role: "reviewer", machine: REMOTE, name: "rv" };
  it.each([ON_STDERR, ...THROWN])("起角色照旧被拒，工人核对自己的模型、审查数设备上有几家模型都一样：$how", async ({ reply, says }) => {
    expect(await runsAfter(/^agy models/u, reply, 400, [/model check/iu, says], WORKER)).toBe(0);
    // 组里已有同一家的工人，审查才要数设备上有几家模型；抛异常时这一路只写归哪一类。
    expect(await runsAfter(/^agy models/u, reply, 400, [/model check/iu, reply instanceof Error ? /\bmodel_check_exec_failed\b/u : says], REVIEWER, "claude-sonnet-5-5-high"), "只有先起的工人").toBe(1);
  });

  it.each([{ code: 1, stderr: `${RAW}: command not found` }, enoent])("审查数设备上有几家模型时，别的程序没装：照旧跳过它、起得来（第 %# 种）", async (reply) => {
    // 只剩一家时才许同家，所以返回里标着降级，就说明真的数过、而且没把它算进去。
    expect(await runsAfter(/^agy models/u, reply, 200, [/"role":"reviewer"/u, /"degradedToSameVendor":true/u], REVIEWER, "claude-sonnet-5-5-high"), "先起的工人、审查，中间可能有探测用的").toBeGreaterThan(1);
  });
});

describe("核对预写测试没成", () => {
  const [PRE, HEAD, PARENT, BLOB] = ["a", "b", "c", "d"].map((digit) => digit.repeat(40));
  const FILE = "apps/x/new.test.ts";
  const answer = (command: string, root: boolean): FakeHcExecOutput => {
    if (command.includes("rev-parse")) return { stdout: `${command.includes(`${String(PRE)}^`) ? String(PRE) : String(HEAD)}\n` };
    if (command.includes("cat-file")) return { stdout: `tree ${String(BLOB)}\n${root ? "" : `parent ${String(PARENT)}\n`}\nsubject\n` };
    if (command.includes("diff-tree")) return { stdout: `:000000 100644 ${"0".repeat(40)} ${String(BLOB)} A\0${FILE}\0` };
    return { stdout: `100644 blob ${String(BLOB)}\t${FILE}\0` };
  };
  const check = async (part: RegExp | null, reply: Reply, root = false) => ({ reason: "", message: "", ...await checkPretestsUnchanged({
    client: {
      execOnMachine: ({ argv }) => {
        const command = argv.join(" ");
        if (part?.test(command) !== true) return Promise.resolve(fakeHcExecResult(answer(command, root)));
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(fakeHcExecResult(reply));
      },
    },
  }, { machine: REMOTE, repoPath: TREE.repoPath, pretestsCommit: String(PRE), headCommit: String(HEAD) }) });

  it("对照：都正常时核对得过", async () => {
    for (const root of [false, true]) expect(await check(null, {}, root)).toMatchObject({ ok: true });
  });

  // 查提交退非 0 一直归成「没有这个提交」；吐乱文字时各步原来归哪一类就还是哪一类。
  const STEPS = [
    { step: "查预写测试提交", part: /rev-parse .*a{40}/u, failed: "commit_not_found", garbage: "commit_not_found", root: false },
    { step: "查待判提交", part: /rev-parse .*b{40}/u, failed: "commit_not_found", garbage: "commit_not_found", root: false },
    { step: "读提交", part: /cat-file/u, failed: "git_command_failed", garbage: "commit_parse_failed", root: false },
    { step: "列改动", part: /diff-tree/u, failed: "git_command_failed", garbage: "diff_tree_parse_failed", root: false },
    { step: "列首个提交的文件", part: /ls-tree -r/u, failed: "git_command_failed", garbage: "pretests_empty", root: true },
    { step: "列待判提交的文件", part: /ls-tree --full-tree/u, failed: "git_command_failed", garbage: "pretests_modified", root: false },
  ];

  const CASES = STEPS.flatMap(({ failed, garbage, ...step }) => [
    // 「没有这个提交」本身就是原因，不另要退出码。
    ...[ON_STDERR, ON_STDOUT].map((mode) => ({ ...step, ...mode, reason: failed, says: failed === "commit_not_found" ? /verified|not found/iu : mode.says })),
    ...THROWN.map(({ how, reply, says }) => ({ ...step, how, reply, says, reason: "git_exec_error" })),
    { ...step, ...TIMED_OUT, reason: "git_timeout" },
    { ...step, how: "退 0，但吐的是乱文字", reply: GARBAGE, reason: garbage, says: /./u },
  ]);
  const BAD_PARENT = { step: "读提交", how: "父提交那行是乱文字", part: /cat-file/u, reply: { stdout: `parent ${RAW}\n\nsubject\n` }, reason: "commit_not_found", says: /./u, root: false };
  it.each([...CASES, BAD_PARENT])("$step：$how", async ({ part, reply, root, reason, says }) => {
    const result = await check(part, reply, root);
    expect(result).toMatchObject({ ok: false, reason });
    expect(result.message, "说明里带出了原文或仓库的实际路径").not.toMatch(PRIVATE);
    expect(result.message).toMatch(says);
  });
});

describe("任务没投递成", () => {
  const stillStarting = new HerdrRpcError(-32000, `t101 is still starting: nothing was typed; ${RAW}`, { kind: "unavailable" });
  const refused = new HerdrRpcError(-32000, `delivery link lost: ${RAW}`, { kind: "unavailable" });
  const throwAt = (at: Call["name"], err: Error): NonNullable<Broken["call"]> => ({ name }) => name === at ? err : undefined;
  const status = (state: "blocked" | "error"): Partial<HerdrTerminal> => ({ reported: true, status: { state, app: "agy" } });
  /** 起终端之前也要列终端，只弄坏起来以后的。 */
  const listingBreaks = (err: Error): Broken => {
    let started = false;
    return { call: ({ name }) => { started ||= name === "run"; return started && name === "list" ? err : undefined; } };
  };

  /** `sends` 是发了几次话，2 就是一直在再试。 */
  const CASES: readonly { readonly why: string; readonly how: () => Broken; readonly says: RegExp; readonly sends: 0 | 1 | 2; readonly waitMs?: number }[] = [
    { why: "停在弹框上，屏幕上有邮箱", how: () => ({ looks: status("blocked") }), says: /blocked/iu, sends: 0 },
    { why: "程序报错，读屏幕抛异常", how: () => ({ looks: status("error"), call: throwAt("screen", plain) }), says: /error/iu, sends: 0 },
    { why: "程序已经退出", how: () => ({ looks: { state: "finished" } }), says: /exit|finished/iu, sends: 0 },
    { why: "发话抛异常", how: () => ({ call: throwAt("send", plain) }), says: codeOf(plain), sends: 1 },
    { why: "发话抛异常，带原因码、没写 still starting", how: () => ({ call: throwAt("send", refused) }), says: codeOf(refused), sends: 1 },
    { why: "发进去了，15 秒没开始干", how: () => ({ answers: { started: false } }), says: /idle|not start/iu, sends: 1, waitMs: 20_000 },
    { why: "一直没报状态，等满 60 秒", how: () => ({ looks: { reported: false, status: null } }), says: /unreported|60 ?s|not ready/iu, sends: 0, waitMs: 65_000 },
    { why: "一直 still starting，等满 60 秒", how: () => ({ call: throwAt("send", stillStarting) }), says: /still starting|not settled/iu, sends: 2, waitMs: 65_000 },
    { why: "列终端一直抛异常，等满 60 秒", how: () => listingBreaks(offline), says: codeOf(offline), sends: 0, waitMs: 65_000 },
  ];
  /** 叫人去看那个终端：动词后面同一句里说的是那个终端或它的地址。 */
  const LOOK_AT_IT = new RegExp(`(?<!not )\\b(?:look|check|open|view|see|go|attach|inspect|visit)\\b[^.]*(?:\\b(?:that|the|this) terminal\\b|${ADDRESS})`, "iu");

  /** 两种说明都要有的：哪一步没成、终端地址；不带屏幕上的字。 */
  function expectDeliveryAnswer(spawned: Spawned, { says, sends }: (typeof CASES)[number]): void {
    expectAnswer(spawned, 503, /deliver/iu, says);
    expect(spawned.text).toContain(ADDRESS);
    expect(spawned.text, "带出了屏幕上的字").not.toMatch(/Welcome back|trust this folder/u);
    expect(Math.min(sent, 2), "再不再试跟原来一样").toBe(sends);
  }

  it.each(CASES)("终端已撤掉，叫人在同一个目录里手工起一次同一个程序，不叫人看那个终端：$why", async (item) => {
    const spawned = await spawnBroken(item.how(), WORKER, item.waitMs);
    expectDeliveryAnswer(spawned, item);
    expect(spawned.core.kills).toEqual([ADDRESS]);
    for (const part of [/~\/trees\/wk\b/u, /\bagy\b/u, /by hand|manually|yourself/iu]) expect(spawned.text).toMatch(part);
    expect(spawned.text, "终端已经没了，别叫人去看").not.toMatch(LOOK_AT_IT);
  });

  it.each(CASES)("终端没撤成，叫人到那个终端看，留下的目录写成 ~/…：$why", async (item) => {
    const how = item.how();
    const spawned = await spawnBroken({ ...how, call: (call) => call.name === "kill" ? plain : how.call?.(call) }, WORKER, item.waitMs);
    expectDeliveryAnswer(spawned, item);
    expect(spawned.text).toMatch(LOOK_AT_IT);
    expect(spawned.text).toContain("worktree ~/trees/wk");
  });

  it("对照：先报两次 still starting 再收下，照旧算送到，只送一次", async () => {
    const spawned = await spawnBroken({ call: (call) => call.name === "send" && call.sent < 2 ? stillStarting : undefined }, WORKER, 5_000);
    expectAnswer(spawned, 200);
    expect(sent).toBe(3);
    expect(spawned.core.sends).toHaveLength(1);
  });
});

describe("打了「可以照实给人看」记号的 503：工作目录不在家目录底下，也不带本机路径", () => {
  const OUTSIDE = { ...WORKER, worktree: { ...TREE, repoPath: "/srv/orca/repos/app", worktreePath: "/srv/orca/trees/wk" } };
  const looks: Broken["looks"] = { reported: true, status: { state: "blocked", app: "agy" } };
  const MARKED = /"explained":true/u;

  it.each<{ readonly step: string; readonly how: Broken; readonly says: RegExp }>([
    { step: "停在框上，都撤干净了", how: { looks }, says: /in the same directory/u },
    { step: "终端没停掉", how: { looks, call: ({ name }) => name === "kill" ? plain : undefined }, says: /\(worktree; branch feat\/wk/u },
    { step: "工作目录没删掉", how: { looks, ...breakExec(/worktree remove/u, plain) }, says: /\(worktree; branch feat\/wk/u },
    { step: "角色目录没删掉", how: { looks, ...breakExec(/^rm -rf -- \/tmp\/orca-role/u, plain) }, says: /\(role directory\)/u },
    { step: "角色目录都没建成", how: breakExec(/^mktemp /u, plain), says: /mktemp/u },
    { step: "还没挑设备就列不出终端", how: { call: ({ name }) => name === "list" ? plain : undefined }, says: /Listing terminals failed/u },
  ])("$step", async ({ how, says }) => {
    const spawned = await spawnBroken(how, OUTSIDE);
    expectAnswer(spawned, 503, MARKED, says);
    expect(spawned.text).not.toMatch(/\/(?:srv|tmp)\//u);
  });

  it("对照：别的接口把异常原文写进 503，不打记号，命令行就不会照打", async () => {
    const env = await startMemorySpawn({ wrap: breakable });
    const groupId = await env.startGroup();
    broken = { call: ({ name }) => name === "getDoc" ? new Error("closed: spawn /srv/orca/bin/hc") : undefined };
    const { status, text } = await env.send("GET", `/work-groups/${groupId}`);
    expect(status, text).toBe(503);
    expect(text).toContain("BACKEND_UNAVAILABLE");
    expect(text).not.toMatch(MARKED);
  });
});

describe("回滚和清理没成：日志写哪一步和原因码，落盘清洗以后仍看得到", () => {
  /** 名叫 code 的字段落盘时会整个隐去，所以先照日志文件的规矩清洗一遍再找。 */
  function loggedFields(logs: readonly string[], event: string): string {
    const entries = logs.map((line) => parseJson(line, z.looseObject({ event: z.string() }))).filter((entry) => entry.event === event);
    expect(entries, `应有一条 ${event}`).toHaveLength(1);
    return JSON.stringify(entries.map((entry) => sanitizeLogFields(entry, { homeDir: "", hostName: "" })));
  }

  const refuse = (part: RegExp, reply: Reply): Broken => ({ ...breakExec(part, reply), looks: { reported: true, status: { state: "blocked", app: "agy" } } });
  /** 任务发不出去，之后凡是 `at` 说的调用都抛异常。 */
  const afterSend = (at: (call: Call) => boolean): Broken => ({ call: (call) => call.name === "send" || (call.sent > 0 && at(call)) ? offline : undefined });
  const TREE_LEFT = /worktree ~\/trees\/wk\b/u;
  const BRANCH_LEFT = /branch feat\/wk/u;

  it.each<{ readonly step: string; readonly how: Broken; readonly event: string; readonly left: RegExp; readonly says: RegExp }>([
    ...[ON_STDERR, ON_STDOUT, ...THROWN].flatMap(({ how, reply, says }) => [
      { step: `删工作目录：${how}`, how: refuse(/worktree remove/u, reply), event: "work_group_spawn_rollback_worktree_failed", left: TREE_LEFT, says },
      { step: `删分支：${how}`, how: refuse(/branch -D/u, reply), event: "work_group_spawn_rollback_branch_failed", left: BRANCH_LEFT, says },
    ]),
    ...THROWN.map(({ how, reply, says }) => ({ step: `删角色目录：${how}`, how: refuse(/^rm -rf -- \/tmp\/orca-role/u, reply), event: "work_group_spawn_rollback_dir_failed", left: /role directory/u, says })),
    { step: "停终端", how: afterSend(({ name }) => name === "kill"), event: "work_group_spawn_rollback_terminal_failed", left: TREE_LEFT, says: codeOf(offline) },
    { step: "停不掉终端，名额又换不了名", how: afterSend(({ name, detail }) => name === "kill" || (name === "getDoc" && detail === "orca-slots")), event: "work_group_spawn_rollback_slots_rebind_failed", left: /concurrency slots/u, says: codeOf(offline) },
    { step: "放名额", how: afterSend(({ name, detail }) => name === "setDoc" && detail === "orca-slots"), event: "work_group_spawn_rollback_slots_failed", left: /concurrency slots/u, says: codeOf(offline) },
    { step: "改花名册", how: afterSend(({ name, detail }) => name === "setDoc" && detail.startsWith("owg-")), event: "work_group_spawn_rollback_roster_failed", left: /roster/u, says: codeOf(offline) },
  ])("$step", async ({ how, event, left, says }) => {
    const spawned = await spawnBroken(how, { ...WORKER, slotScopes: [SCOPE] });
    expect(spawned.status, spawned.text).toBe(503);
    const logged = loggedFields(spawned.logs, event);
    expect(logged, "日志里带出了原文").not.toMatch(PRIVATE);
    expect(logged).toMatch(says);
    expectAnswer(spawned, 503, left);
  });

  it.each(THROWN)("终端一起来就结束，清角色目录：$how；照旧算起成了", async ({ reply, says }) => {
    const spawned = await spawnBroken({ ...breakExec(/^rm -rf -- \/tmp\/orca-role/u, reply), looks: { state: "finished" } }, { ...WORKER, prompt: undefined });
    expectAnswer(spawned, 200);
    expect(loggedFields(spawned.logs, "work_group_role_dir_cleanup_failed")).toMatch(says);
  });
});

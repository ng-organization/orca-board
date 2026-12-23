// #911 验收（标准 1、标准 2）：工作组、席位命令开放给 AI 命令行，单数别名可用，`orca device check <machine>` 可用。
// 只经公开入口（runOrcaCli / createDefaultCliDeps / contract / generateCliCommands / routeCliArgv）测外面看得到的行为；
// 不起子进程，后台用 fetchImpl 假替身，ORCA_HOME 与 home 都指到临时目录。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllErrorCodeSchema, baseContract, contract, listContractProcedures, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_CLI_ALIASES,
  createDefaultCliDeps,
  generateCliCommands,
  mapErrorCodeToExitCode,
  routeCliArgv,
  runOrcaCli,
} from "../index.ts";

const GROUP = "wg-911-abc123";
const SHA = "a".repeat(64);
const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const OTHER_TOKEN = "owner_token_fedcba9876543210fedcba9876543210";
const HAN = /\p{Script=Han}/u;
const WORK_GROUP_SUBS: readonly string[] = ["start", "list", "get", "check-device", "spawn", "report", "set-queue", "wait", "wait-all", "disband"];
const SLOT_SUBS: readonly string[] = ["acquire", "release", "list"];
const EXPECTED_KEY_PATHS: readonly string[] = [
  "slots.acquire", "slots.list", "slots.release",
  "workGroups.checkDevice", "workGroups.disband", "workGroups.dispatch", "workGroups.get", "workGroups.list",
  "workGroups.merge", "workGroups.report", "workGroups.reportDispatch", "workGroups.setQueue", "workGroups.spawn",
  "workGroups.start", "workGroups.wait", "workGroups.waitAll",
];

const ROSTER = {
  groupId: GROUP, projectId: "other", issueNumber: 911, leadTerminalId: "t1",
  configVersion: SHA, createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
};
const CHECK_OUTPUT = { ok: true, machine: "m2", checks: [{ id: "hc_version", status: "pass", message: "hc ready" }] };
const RESPONSES = new Map<string, unknown>([
  ["POST /work-groups", { groupId: GROUP, configVersion: SHA, workGroup: ROSTER }],
  ["GET /work-groups", { workGroups: [ROSTER] }],
  [`GET /work-groups/${GROUP}`, { workGroup: ROSTER, inbox: [] }],
  ["POST /work-groups/devices/m2/check", CHECK_OUTPUT],
  [`POST /work-groups/${GROUP}/spawn`, {
    groupId: GROUP, terminalId: "t9", address: "m2/t9", machine: "m2", role: "coder",
    aiProgram: "agy", model: "gemini-helium-high", degradedToSameVendor: false,
  }],
  [`POST /work-groups/${GROUP}/wait`, { groupId: GROUP, ended: false, reason: "timeout", terminal: null, unreadCount: 0 }],
  ["POST /work-groups/wait-all", { timedOut: true, reason: "timeout", notices: [] }],
  [`POST /work-groups/${GROUP}/disband`, { groupId: GROUP, disbanded: true, stoppedMembers: [], releasedHolders: [], worktrees: [] }],
  ["POST /slots/acquire", { scope: "project:other", holder: "t1", status: "acquired", position: 0 }],
  ["POST /slots/release", { scope: "project:other", holder: "t1", released: true, promotedHolders: [] }],
  ["GET /slots", { slots: [] }],
]);

const EnvelopeSchema = z.object({
  error: z.object({ code: AllErrorCodeSchema, retryable: z.boolean(), aiHint: z.string(), message: z.string() }),
});
const CliMetaSchema = z.object({ cli: z.object({ exposeToAiCli: z.boolean() }) });

interface RecordedRequest {
  readonly method: string;
  readonly url: URL;
  readonly body: string;
  readonly authorization: string | null;
}
interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests: readonly RecordedRequest[];
}
interface RunOptions {
  readonly lang?: string;
  readonly networkDown?: boolean;
  readonly orcaHome?: string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function makeOrcaHome(token: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-911-cli-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await mkdir(join(dir, "home"), { recursive: true });
  await writeFile(join(dir, "config", "owner-credential.json"), `${JSON.stringify({ token })}\n`, { mode: 0o600 });
  return dir;
}

function respondJson(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

async function runCli(argv: readonly string[], options: RunOptions = {}): Promise<CliRun> {
  const orcaHome = options.orcaHome ?? (await makeOrcaHome(OWNER_TOKEN));
  const out: string[] = [];
  const err: string[] = [];
  const requests: RecordedRequest[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = await request.clone().text();
    requests.push({ method: request.method, url, body, authorization: request.headers.get("authorization") });
    if (options.networkDown === true) throw new TypeError("fetch failed");
    const found = RESPONSES.get(`${request.method} ${url.pathname.replace(/^\/api(?=\/)/u, "")}`);
    return found === undefined ? respondJson({ code: "NOT_FOUND" }, 404) : respondJson(found, 200);
  };
  const env = { ORCA_HOME: orcaHome, HC_SESSION: "orca-911-unit-session", ...(options.lang !== undefined ? { ORCA_LANG: options.lang } : {}) };
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env,
    homeDir: join(orcaHome, "home"),
    realHomeDir: join(orcaHome, "home"),
    fetchImpl,
    writeStdout: (t) => { out.push(t); },
    writeStderr: (t) => { err.push(t); },
  }));
  return { code, stdout: out.join(""), stderr: err.join(""), requests };
}

function expectUnifiedFailure(run: CliRun, code: z.infer<typeof AllErrorCodeSchema>): void {
  expect(run.code).not.toBe(0);
  expect(run.stdout).toBe("");
  const envelope = parseJson(run.stderr, EnvelopeSchema);
  expect(envelope.error.code).toBe(code);
  expect(run.code).toBe(mapErrorCodeToExitCode(envelope.error.code));
}

function onlyRequestBody(run: CliRun): unknown {
  expect({ code: run.code, requests: run.requests.length }).toEqual({ code: 0, requests: 1 });
  return parseJson(run.requests[0]?.body ?? "", z.unknown());
}

async function expectHelpExits0(forms: readonly (readonly string[])[]): Promise<void> {
  for (const form of forms) {
    const run = await runCli([...form, "--help"]);
    expect({ form, code: run.code, requests: run.requests }).toEqual({ form, code: 0, requests: [] });
  }
}

function commandSummary(helpText: string, commandPath: string): string | undefined {
  const line = helpText.split("\n").find((l) => l.startsWith(`  ${commandPath} `) || l === `  ${commandPath}`);
  return line?.slice(line.lastIndexOf("  ") + 2);
}

it("#911 标准1：contract 中工作组 9 个、席位 3 个接口全部开放给 AI 命令行（exposeToAiCli: true）", () => {
  const entries = listContractProcedures(baseContract).filter((e) => /^(?:workGroups|slots)\./u.test(e.keyPath));
  expect(entries.map((e) => e.keyPath).sort()).toEqual(EXPECTED_KEY_PATHS);
  for (const entry of entries) {
    const meta = CliMetaSchema.parse(entry.procedure["~orpc"].meta);
    expect({ keyPath: entry.keyPath, exposeToAiCli: meta.cli.exposeToAiCli }).toEqual({ keyPath: entry.keyPath, exposeToAiCli: true });
  }
  const generated = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });
  const byKey = new Map(generated.map((c) => [c.keyPath, c.commandPath.join(" ")]));
  for (const sub of WORK_GROUP_SUBS) {
    expect([...byKey.values()]).toContain(`work-groups ${sub}`);
  }
  for (const sub of SLOT_SUBS) expect(byKey.get(`slots.${sub}`)).toBe(`slots ${sub}`);
});

it("#911 标准1：routeCliArgv 把 work-groups / slots 子命令路由到对应接口并保留其余参数", () => {
  const commands = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });
  const cases: ReadonlyArray<readonly [readonly string[], string, readonly string[]]> = [
    [["work-groups", "check-device", "--machine", "m2"], "workGroups.checkDevice", ["--machine", "m2"]],
    [["work-groups", "list"], "workGroups.list", []],
    [["slots", "acquire", "--scope", "project:other"], "slots.acquire", ["--scope", "project:other"]],
    [["slots", "list"], "slots.list", []],
  ];
  for (const [argv, keyPath, rest] of cases) {
    const routed = routeCliArgv(argv, commands);
    expect(routed.ok && routed.match.kind === "generated" ? [routed.match.command.keyPath, routed.match.args] : routed).toEqual([keyPath, rest]);
  }
});

it("#911 标准1：orca --help（中文）列出全部 work-groups / slots 命令且摘要为中文，device 摘要以（ls、revoke、check）结尾", async () => {
  const run = await runCli(["--help"]);
  expect([run.code, run.stderr]).toEqual([0, ""]);
  for (const path of [...WORK_GROUP_SUBS.map((s) => `work-groups ${s}`), ...SLOT_SUBS.map((s) => `slots ${s}`)]) {
    const summary = commandSummary(run.stdout, path);
    expect({ path, translated: summary !== undefined && HAN.test(summary) }).toEqual({ path, translated: true });
  }
  expect(run.stdout).toMatch(/^ {2}device {5}\S.*（ls、revoke、check）$/mu);
});

it("#911 标准1：orca --help（英文）列出全部 work-groups / slots 命令且摘要为英文，device 摘要含 check", async () => {
  const run = await runCli(["--help"], { lang: "en" });
  expect([run.code, run.stderr]).toEqual([0, ""]);
  for (const path of [...WORK_GROUP_SUBS.map((s) => `work-groups ${s}`), ...SLOT_SUBS.map((s) => `slots ${s}`)]) {
    const summary = commandSummary(run.stdout, path) ?? "";
    expect({ path, english: summary.length > 0 && !HAN.test(summary) }).toEqual({ path, english: true });
  }
  const deviceLine = run.stdout.split("\n").find((l) => l.startsWith("  device ")) ?? "";
  expect(deviceLine).toMatch(/\bcheck\b/u);
  expect(deviceLine).not.toMatch(HAN);
});

it("#911 标准1：work-groups / work-group / slots 每个子命令 --help 都退出 0，给出接口路径与中英文摘要", async () => {
  const forms = [
    ...WORK_GROUP_SUBS.flatMap((s) => (s === "set-queue" ? [["work-groups", s], ["work-groups", "queue"], ["work-group", "queue"]] : [["work-groups", s], ["work-group", s]])),
    ...SLOT_SUBS.map((s) => ["slots", s]),
  ];
  for (const form of forms) {
    const zh = await runCli([...form, "--help"]);
    const en = await runCli([...form, "--help"], { lang: "en" });
    const zhSummary = zh.stdout.split("\n")[1] ?? "";
    const enSummary = en.stdout.split("\n")[1] ?? "";
    expect({ form, zh: [zh.code, zh.stderr, HAN.test(zhSummary)], en: [en.code, en.stderr, enSummary.length > 0 && !HAN.test(enSummary)] })
      .toEqual({ form, zh: [0, "", true], en: [0, "", true] });
    expect(zh.stdout).toMatch(form[0] === "slots" ? /\/slots/u : /\/work-groups/u);
    expect([...zh.requests, ...en.requests]).toEqual([]);
  }
});

it("#911 标准1：work-groups 与单数别名 work-group、slots 子命令解析参数并调用对应后台接口", async () => {
  const cases: ReadonlyArray<readonly [readonly string[], string]> = [
    [["work-groups", "start", "--input-json", JSON.stringify({ projectId: "other", issueNumber: 911, leadTerminalId: "t1" })], "POST /work-groups"],
    [["work-group", "list"], "GET /work-groups"],
    [["work-groups", "list"], "GET /work-groups"],
    [["work-group", "get", "--group-id", GROUP], `GET /work-groups/${GROUP}`],
    [["work-group", "check-device", "--machine", "m2"], "POST /work-groups/devices/m2/check"],
    [["work-group", "spawn", "--group-id", GROUP, "--role", "coder", "--machine", "m2"], `POST /work-groups/${GROUP}/spawn`],
    [["work-group", "wait", "--group-id", GROUP, "--timeout-seconds", "5"], `POST /work-groups/${GROUP}/wait`],
    [["work-group", "wait-all", "--timeout-seconds", "5"], "POST /work-groups/wait-all"],
    [["work-group", "disband", "--group-id", GROUP, "--force"], `POST /work-groups/${GROUP}/disband`],
    [["slots", "acquire", "--scope", "project:other", "--holder", "t1"], "POST /slots/acquire"],
    [["slots", "release", "--scope", "project:other", "--holder", "t1"], "POST /slots/release"],
    [["slots", "list"], "GET /slots"],
  ];
  for (const [argv, endpoint] of cases) {
    const run = await runCli(argv);
    const seen = run.requests.map((r) => `${r.method} ${r.url.pathname.replace(/^\/api(?=\/)/u, "")}`);
    expect({ argv, code: run.code, stderr: run.stderr, seen }).toEqual({ argv, code: 0, stderr: "", seen: [endpoint] });
    expect(parseJson(run.stdout, z.unknown())).toEqual(RESPONSES.get(endpoint));
  }
});

it("#911 标准1：work-group / slots 请求体按契约字段名发送（start、disband、acquire、release）", async () => {
  const start = await runCli(["work-group", "start", "--input-json", JSON.stringify({ projectId: "other", issueNumber: 911, leadTerminalId: "t1" })]);
  expect(onlyRequestBody(start)).toEqual({ projectId: "other", issueNumber: 911, leadTerminalId: "t1" });
  const disband = await runCli(["work-groups", "disband", "--group-id", GROUP, "--force"]);
  expect(onlyRequestBody(disband)).toMatchObject({ force: true });
  const acquire = await runCli(["slots", "acquire", "--scope", "project:other", "--holder", "t1", "--limit", "2"]);
  expect(onlyRequestBody(acquire)).toEqual({ scope: "project:other", holder: "t1", limit: 2 });
  const release = await runCli(["slots", "release", "--scope", "project:other", "--holder", "t1", "--force"]);
  expect(onlyRequestBody(release)).toEqual({ scope: "project:other", holder: "t1", force: true });
  expect(start.requests[0]?.authorization).toBe(`Bearer ${OWNER_TOKEN}`);
});

it("#911 标准1：work-group / slots 缺参或非法参数按统一错误格式非 0 退出且不发请求", async () => {
  await expectHelpExits0([["work-group", "get"], ["work-groups", "get"], ["work-group", "wait"], ["slots", "acquire"], ["slots", "release"], ["work-group", "list"]]);
  const bad: readonly (readonly string[])[] = [
    ["work-group", "get"],
    ["work-groups", "get", "--group-id", "not-a-group"],
    ["work-group", "wait", "--group-id", GROUP, "--timeout-seconds", "abc"],
    ["slots", "acquire", "--scope", "bogus", "--holder", "t1"],
    ["slots", "release", "--holder", "t1"],
    ["work-group", "list", "--bogus"],
    ["work-group", "frobnicate"],
  ];
  for (const argv of bad) {
    const run = await runCli(argv);
    expectUnifiedFailure(run, "INVALID_INPUT");
    expect({ argv, requests: run.requests }).toEqual({ argv, requests: [] });
  }
});

it("#911 标准2：orca device check <machine> 与 --machine <machine> 调用 POST /api/work-groups/devices/{machine}/check 并输出标准 JSON", async () => {
  for (const argv of [["device", "check", "m2"], ["device", "check", "--machine", "m2"]]) {
    const run = await runCli(argv);
    expect([run.code, run.stderr]).toEqual([0, ""]);
    expect(run.requests.map((r) => [r.method, r.url.pathname])).toEqual([["POST", "/api/work-groups/devices/m2/check"]]);
    expect(run.requests[0]?.authorization).toBe(`Bearer ${OWNER_TOKEN}`);
    expect(run.stdout).toBe(`${JSON.stringify(CHECK_OUTPUT, null, 2)}\n`);
  }
});

it("#911 标准2：orca device check 支持 --url 与 --orca-home 覆盖后台地址和凭证目录", async () => {
  const viaUrl = await runCli(["device", "check", "m2", "--url", "http://127.0.0.1:49911"]);
  expect([viaUrl.code, viaUrl.requests.map((r) => r.url.origin)]).toEqual([0, ["http://127.0.0.1:49911"]]);
  expect(viaUrl.requests[0]?.url.pathname).toMatch(/\/work-groups\/devices\/m2\/check$/u);
  const otherHome = await makeOrcaHome(OTHER_TOKEN);
  const viaHome = await runCli(["device", "check", "--machine", "m2", "--orca-home", otherHome]);
  expect([viaHome.code, viaHome.requests.map((r) => r.authorization)]).toEqual([0, [`Bearer ${OTHER_TOKEN}`]]);
});

it("#911 标准2：orca device check -h/--help 显示中英文帮助（含 --machine、--url、--orca-home），orca device --help 列出 check", async () => {
  for (const flag of ["--help", "-h"]) {
    const zh = await runCli(["device", "check", flag]);
    const en = await runCli(["device", "check", flag], { lang: "en" });
    expect([zh.code, zh.stderr, en.code, en.stderr, zh.requests.length + en.requests.length]).toEqual([0, "", 0, "", 0]);
    for (const option of ["--machine", "--url", "--orca-home", "-h, --help"]) {
      const zhLine = zh.stdout.split("\n").find((l) => l.trimStart().startsWith(option)) ?? "";
      const enLine = en.stdout.split("\n").find((l) => l.trimStart().startsWith(option)) ?? "";
      expect({ option, zh: HAN.test(zhLine), en: enLine.length > option.length + 2 && !HAN.test(enLine) }).toEqual({ option, zh: true, en: true });
    }
    expect(zh.stdout).toContain("device check");
  }
  const deviceHelp = await runCli(["device", "--help"]);
  expect(deviceHelp.stdout).toMatch(/^ {2}check\s+\S/mu);
});

it("#911 标准2：orca device check 缺参、重参、多参、非法机器名、未知选项按统一错误格式非 0 退出且不发请求", async () => {
  await expectHelpExits0([["device", "check"]]);
  const bad: readonly (readonly string[])[] = [
    ["device", "check"],
    ["device", "check", "m2", "--machine", "m3"],
    ["device", "check", "m2", "m3"],
    ["device", "check", "bad machine!"],
    ["device", "check", "--machine", "-oops"],
    ["device", "check", "m2", "--bogus"],
  ];
  for (const argv of bad) {
    const run = await runCli(argv);
    expectUnifiedFailure(run, "INVALID_INPUT");
    expect({ argv, requests: run.requests }).toEqual({ argv, requests: [] });
  }
});

it("#911 标准2：orca device check 后台不可达时按统一错误格式非 0 退出并标明可重试", async () => {
  const run = await runCli(["device", "check", "m2"], { networkDown: true });
  expectUnifiedFailure(run, "BACKEND_UNAVAILABLE");
  expect(parseJson(run.stderr, EnvelopeSchema).error.retryable).toBe(true);
});

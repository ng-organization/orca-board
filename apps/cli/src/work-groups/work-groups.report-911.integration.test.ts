// #911 验收（标准 3）：orca work-group report 两步上报——先给本终端贴 hc 本机标签，再经 HTTP 上报后台收件箱。
// 假 hc 是临时目录里的可执行脚本（记下每次调用、按终端保存标签），只经注入的 env（PATH、ORCA_HC_BIN、HC_TERMINAL_ID）
// 交给命令行；进程自身的 PATH / ORCA_HC_BIN / HC_SESSION 指向另一个「不该被调用」的假 hc，保证不碰真实终端与真实会话。
// 后台用 createDefaultCliDeps 的 fetchImpl 假替身，ORCA_HOME 与 home 都在临时目录。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllErrorCodeSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, mapErrorCodeToExitCode, runOrcaCli } from "../index.ts";

const GROUP = "wg-911-abc123";
const TERMINAL = "t7";
const SEQ = 3;
const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const DONE_LINK = "https://example.com/evidence/911";
const DONE = { kind: "done", summary: "实现完成", links: [DONE_LINK, "http://example.com/evidence/912"], evidence: "全部测试通过" };
const DECIDE = { kind: "decide", question: "选哪种做法", options: ["做法一", "做法二"], recommendation: "做法一", reason: "改动更小" };
const STUCK = { kind: "stuck", where: "接入后台", tried: "重试三次", needs: "需要后台权限" };
const REPORT_PATH = `/api/work-groups/${GROUP}/report`;

const EnvelopeSchema = z.object({
  error: z.object({ code: AllErrorCodeSchema, retryable: z.boolean(), aiHint: z.string(), message: z.string() }),
});
const HcCallSchema = z.array(z.string());
const HcLabelsSchema = z.record(z.string(), z.record(z.string(), z.string()));

interface Sandbox {
  readonly orcaHome: string;
  readonly homeDir: string;
  readonly binDir: string;
  readonly hcPath: string;
  readonly callsFile: string;
  readonly labelsFile: string;
  readonly poisonCallsFile: string;
}
interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body: string;
  readonly labelCallsBefore: number;
}
interface ReportRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests: readonly RecordedRequest[];
  readonly hcCalls: readonly (readonly string[])[];
  readonly labels: Readonly<Record<string, string>>;
  readonly poisonCalls: readonly (readonly string[])[];
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0)) await fn();
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fakeHcSource(callsFile: string, labelsFile: string): string {
  return [
    'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
    `const callsFile = ${JSON.stringify(callsFile)};`,
    `const labelsFile = ${JSON.stringify(labelsFile)};`,
    "const args = process.argv.slice(2);",
    "appendFileSync(callsFile, `${JSON.stringify(args)}\\n`);",
    'const all = existsSync(labelsFile) ? JSON.parse(readFileSync(labelsFile, "utf8")) : {};',
    'const words = args.filter((a) => !a.startsWith("--"));',
    'if (words[0] === "label") {',
    "  const mine = all[words[1]] ?? {};",
    "  for (const pair of words.slice(2)) {",
    '    const eq = pair.indexOf("=");',
    "    if (eq <= 0) continue;",
    "    const value = pair.slice(eq + 1);",
    '    if (value === "") delete mine[pair.slice(0, eq)]; else mine[pair.slice(0, eq)] = value;',
    "  }",
    "  all[words[1]] = mine;",
    "  writeFileSync(labelsFile, JSON.stringify(all));",
    "  process.stdout.write(`${JSON.stringify({ terminal: words[1], labels: mine })}\\n`);",
    '} else if (words[0] === "get") {',
    "  process.stdout.write(`${JSON.stringify({ id: words[1], labels: all[words[1]] ?? {} })}\\n`);",
    "} else {",
    '  process.stdout.write("[]\\n");',
    "}",
    "",
  ].join("\n");
}

async function writeFakeHc(dir: string, callsFile: string, labelsFile: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const scriptPath = join(dir, "fake-hc.mjs");
  await writeFile(scriptPath, fakeHcSource(callsFile, labelsFile), "utf8");
  const hcPath = join(dir, "hc");
  await writeFile(hcPath, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`, { mode: 0o755 });
  return hcPath;
}

async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "orca-911-report-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const orcaHome = join(root, "orca-home");
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await writeFile(join(orcaHome, "config", "owner-credential.json"), `${JSON.stringify({ token: OWNER_TOKEN })}\n`, { mode: 0o600 });
  const homeDir = join(root, "home");
  await mkdir(homeDir, { recursive: true });
  const callsFile = join(root, "hc-calls.jsonl");
  const labelsFile = join(root, "hc-labels.json");
  const binDir = join(root, "bin");
  const hcPath = await writeFakeHc(binDir, callsFile, labelsFile);
  const poisonDir = join(root, "poison-bin");
  const poisonCallsFile = join(root, "poison-calls.jsonl");
  const poisonHc = await writeFakeHc(poisonDir, poisonCallsFile, join(root, "poison-labels.json"));
  vi.stubEnv("PATH", poisonDir);
  vi.stubEnv("ORCA_HC_BIN", poisonHc);
  vi.stubEnv("HC_SESSION", "orca-911-poison-session");
  vi.stubEnv("HC_TERMINAL_ID", undefined);
  return { orcaHome, homeDir, binDir, hcPath, callsFile, labelsFile, poisonCallsFile };
}

async function readCalls(file: string): Promise<readonly (readonly string[])[]> {
  const text = await readFile(file, "utf8").catch((err: unknown) => {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return "";
    throw err;
  });
  return text.split("\n").filter((l) => l.length > 0).map((l) => parseJson(l, HcCallSchema));
}

async function readTerminalLabels(box: Sandbox): Promise<Readonly<Record<string, string>>> {
  const text = await readFile(box.labelsFile, "utf8").catch((err: unknown) => {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return "{}";
    throw err;
  });
  return parseJson(text, HcLabelsSchema)[TERMINAL] ?? {};
}

function isLabelCall(args: readonly string[]): boolean {
  return args.filter((a) => !a.startsWith("--"))[0] === "label";
}

function reportArgv(form: readonly string[], input: Readonly<Record<string, unknown>>): readonly string[] {
  return [...form, "--input-json", JSON.stringify(input)];
}

function reportInput(report: unknown): Readonly<Record<string, unknown>> {
  return { groupId: GROUP, from: TERMINAL, seq: SEQ, report };
}

async function runReport(argv: readonly string[], opts: { readonly terminal: boolean; readonly networkDown?: boolean }): Promise<ReportRun> {
  const box = await makeSandbox();
  const out: string[] = [];
  const err: string[] = [];
  const requests: RecordedRequest[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    const labelCallsBefore = (await readCalls(box.callsFile)).filter(isLabelCall).length;
    const body = await request.clone().text();
    requests.push({ method: request.method, pathname: new URL(request.url).pathname, body, labelCallsBefore });
    if (opts.networkDown === true) throw new TypeError("fetch failed");
    const reply = { groupId: GROUP, seq: SEQ, deliveredReportSeq: SEQ, deduplicated: false };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  const env = {
    ORCA_HOME: box.orcaHome,
    PATH: box.binDir,
    ORCA_HC_BIN: box.hcPath,
    HC_SESSION: "orca-911-report-session",
    ...(opts.terminal ? { HC_TERMINAL_ID: TERMINAL } : {}),
  };
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env,
    homeDir: box.homeDir,
    realHomeDir: box.homeDir,
    fetchImpl,
    writeStdout: (t) => { out.push(t); },
    writeStderr: (t) => { err.push(t); },
  }));
  return {
    code, stdout: out.join(""), stderr: err.join(""), requests,
    hcCalls: await readCalls(box.callsFile),
    labels: await readTerminalLabels(box),
    poisonCalls: await readCalls(box.poisonCallsFile),
  };
}

const ORDER_CASES = [
  { name: "work-group report done", form: ["work-group", "report"], report: DONE, ref: DONE_LINK },
  { name: "work-groups report done", form: ["work-groups", "report"], report: DONE, ref: DONE_LINK },
  { name: "work-group report decide", form: ["work-group", "report"], report: DECIDE, ref: undefined },
  { name: "work-groups report stuck", form: ["work-groups", "report"], report: STUCK, ref: undefined },
];

it.each(ORDER_CASES)("#911 标准3：有 HC_TERMINAL_ID 时 $name 先贴本机标签再 POST 后台收件箱", async ({ form, report, ref }) => {
  const run = await runReport(reportArgv(form, reportInput(report)), { terminal: true });
  expect([run.code, run.poisonCalls]).toEqual([0, []]);
  const expectedLabels = [TERMINAL, `orca.report=${report.kind}`, `orca.report.seq=${String(SEQ)}`, ...(ref !== undefined ? [`orca.report.ref=${ref}`] : [])];
  const labelCalls = run.hcCalls.filter(isLabelCall);
  expect(labelCalls).toContainEqual(expect.arrayContaining(expectedLabels));
  expect(run.requests.map((r) => [r.method, r.pathname])).toEqual([["POST", REPORT_PATH]]);
  expect(run.requests[0]?.labelCallsBefore).toBeGreaterThanOrEqual(1);
  expect(parseJson(run.requests[0]?.body ?? "", z.unknown())).toMatchObject({ seq: SEQ, report });
  expect(run.labels).toMatchObject({ "orca.report": report.kind, "orca.report.seq": String(SEQ), ...(ref !== undefined ? { "orca.report.ref": ref } : {}) });
  expect(() => parseJson(run.stdout, z.unknown())).not.toThrow();
});

const INVALID_CASES = [
  { name: "done 链接为空白", form: ["work-group", "report"], input: reportInput({ ...DONE, links: ["   "] }) },
  { name: "done 链接为 javascript:", form: ["work-group", "report"], input: reportInput({ ...DONE, links: ["javascript:alert(1)"] }) },
  { name: "done 链接为 file:", form: ["work-groups", "report"], input: reportInput({ ...DONE, links: ["file:///etc/passwd"] }) },
  { name: "done 合法链接混入 javascript:", form: ["work-groups", "report"], input: reportInput({ ...DONE, links: [DONE_LINK, "javascript:alert(1)"] }) },
  { name: "done 缺 evidence", form: ["work-group", "report"], input: reportInput({ kind: "done", summary: "s", links: [DONE_LINK] }) },
  { name: "stuck 缺 needs", form: ["work-groups", "report"], input: reportInput({ kind: "stuck", where: "w", tried: "t" }) },
  { name: "seq 为 0", form: ["work-group", "report"], input: { groupId: GROUP, from: TERMINAL, seq: 0, report: DONE } },
  { name: "缺 groupId", form: ["work-groups", "report"], input: { from: TERMINAL, seq: SEQ, report: DONE } },
];

it.each(INVALID_CASES)("#911 标准3：前置校验拦下非法输入（$name），非 0 退出，既不贴 hc 本机标签也不发 HTTP", async ({ form, input }) => {
  const help = await runReport([...form, "--help"], { terminal: true });
  expect({ code: help.code, requests: help.requests, hcLabels: help.hcCalls.filter(isLabelCall) }).toEqual({ code: 0, requests: [], hcLabels: [] });
  const run = await runReport(reportArgv(form, input), { terminal: true });
  expect(run.code).not.toBe(0);
  const envelope = parseJson(run.stderr, EnvelopeSchema);
  expect([envelope.error.code, run.code]).toEqual(["INVALID_INPUT", mapErrorCodeToExitCode("INVALID_INPUT")]);
  expect(run.hcCalls.filter(isLabelCall)).toEqual([]);
  expect(run.labels).toEqual({});
  expect(run.requests).toEqual([]);
  expect(run.poisonCalls).toEqual([]);
});

it("#911 标准3：无 HC_TERMINAL_ID 时跳过 hc 本机标签，直接经 HTTP 上报成功（work-group 与 work-groups 两种写法）", async () => {
  const cases: ReadonlyArray<readonly [readonly string[], unknown]> = [[["work-group", "report"], STUCK], [["work-groups", "report"], DONE]];
  for (const [form, report] of cases) {
    const run = await runReport(reportArgv(form, reportInput(report)), { terminal: false });
    expect([run.code, run.poisonCalls]).toEqual([0, []]);
    expect(run.hcCalls.filter(isLabelCall)).toEqual([]);
    expect(run.requests.map((r) => [r.method, r.pathname])).toEqual([["POST", REPORT_PATH]]);
    expect(parseJson(run.requests[0]?.body ?? "", z.unknown())).toMatchObject({ seq: SEQ, report });
  }
});

it("#911 标准3：本机标签已贴、后台不可达时非 0 退出并提示可重试，且第一步写入的本机标签原样保留", async () => {
  const run = await runReport(reportArgv(["work-group", "report"], reportInput(DONE)), { terminal: true, networkDown: true });
  expect(run.code).not.toBe(0);
  expect(run.stdout).toBe("");
  const envelope = parseJson(run.stderr, EnvelopeSchema);
  expect(envelope.error.retryable).toBe(true);
  expect(run.code).toBe(mapErrorCodeToExitCode(envelope.error.code));
  expect(run.stderr).toMatch(/标签|label/iu);
  expect(run.requests.length).toBeGreaterThanOrEqual(1);
  expect(run.requests[0]?.labelCallsBefore).toBeGreaterThanOrEqual(1);
  expect(run.labels).toEqual({ "orca.report": "done", "orca.report.seq": String(SEQ), "orca.report.ref": DONE_LINK });
  const removals = run.hcCalls.flat().filter((a) => /^orca\.report(?:\.seq|\.ref)?=$/u.test(a));
  expect(removals).toEqual([]);
  expect(run.poisonCalls).toEqual([]);
});

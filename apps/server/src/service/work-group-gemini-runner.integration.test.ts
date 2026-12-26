// 在目标设备上跑 Gemini App 活的独立脚本：真起 node 子进程，gemini_ctl.py 与 orca 换成记账的假程序。
// 写到终端的状态按 herdr-core 的规则拆，拆不出来的是 null。
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StuckReportPayloadSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { readHerdrStatuses } from "./work-group-gemini-osc-test-fixture.ts";
import {
  GEMINI_APP_RUNNER_FILENAME,
  buildGeminiAppRunnerScript,
} from "./work-group-gemini-runner.ts";

const WORKING = { state: "working", app: "gemini_app", msg: "Running gemini_app role task" };
const DONE = { state: "done", app: "gemini_app", msg: "gemini_app task completed" };

const msgMatching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const msgContaining = (part: string): unknown => expect.stringContaining(part);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const StringArraySchema = z.array(z.string());

function cleanGitEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(base)) {
    if (val === undefined || key === "GIT_EDITOR" || key === "GIT_PAGER") continue;
    env[key] = val;
  }
  return env;
}

/** 转成只含 ASCII 的 Python 字符串字面量（非 ASCII 用 \u / \U 转义），避免老版本 Python 读超长多字节行时切坏字。 */
function pyAsciiString(text: string): string {
  const escaped = Array.from(text, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || ch === '"') return `\\${ch}`;
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    if (code >= 0x20 && code <= 0x7e) return ch;
    return code <= 0xffff
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : `\\U${code.toString(16).padStart(8, "0")}`;
  }).join("");
  return `"${escaped}"`;
}

function buildStubCtl(ctlLogPath: string, bodyLines: readonly string[]): string {
  return [
    "import json, sys",
    `LOG = ${pyAsciiString(ctlLogPath)}`,
    "args = sys.argv[1:]",
    "with open(LOG, 'a', encoding='utf-8') as f:",
    "    f.write(json.dumps(args) + '\\n')",
    "cmd = args[0] if args else ''",
    ...bodyLines,
    "",
  ].join("\n");
}

function writeStubBinaries(params: {
  readonly roleDir: string;
  readonly binDir: string;
  readonly orcaLog: string;
  readonly orcaExit: number;
}): void {
  writeFileSync(
    join(params.roleDir, "orca"),
    [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(params.orcaLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
      ...(params.orcaExit !== 0 ? ['process.stderr.write("stub orca failed\\n");'] : []),
      `process.exit(${String(params.orcaExit)});`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  // Stub macOS screen lock and login checks so tests stay deterministic on both macOS and Linux.
  const ioregPath = join(params.binDir, "ioreg");
  writeFileSync(
    ioregPath,
    "#!/bin/sh\necho '<plist><dict><key>IOConsoleUsers</key><array><dict><key>kCGSSessionOnConsoleKey</key><true/></dict></array></dict></plist>'\nexit 0\n",
  );
  chmodSync(ioregPath, 0o755);
  const pgrepPath = join(params.binDir, "pgrep");
  writeFileSync(pgrepPath, "#!/bin/sh\necho Gemini\nexit 0\n");
  chmodSync(pgrepPath, 0o755);
}

function makeSandbox(opts?: {
  readonly ctlBody?: readonly string[];
  readonly orcaExitCode?: number;
  readonly initGit?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), "orca-gemini-runner-"));
  tempDirs.push(root);
  const roleDir = join(root, "role");
  const projectDir = join(root, "project");
  const homeDir = join(root, "home");
  const binDir = join(root, "bin");
  for (const dir of [roleDir, projectDir, homeDir, binDir]) mkdirSync(dir, { recursive: true });

  const runnerPath = join(roleDir, GEMINI_APP_RUNNER_FILENAME);
  const runnerTmp = `${runnerPath}.${String(process.pid)}.tmp`;
  writeFileSync(runnerTmp, buildGeminiAppRunnerScript(), { mode: 0o700 });
  renameSync(runnerTmp, runnerPath);
  const orcaLog = join(root, "orca-calls.jsonl");
  const ctlLog = join(root, "ctl-calls.jsonl");
  writeStubBinaries({ roleDir, binDir, orcaLog, orcaExit: opts?.orcaExitCode ?? 0 });

  if (opts?.ctlBody !== undefined) {
    const ctlDir = join(homeDir, ".agents", "skills", "gemini-task-worker", "scripts");
    mkdirSync(ctlDir, { recursive: true });
    const ctlPath = join(ctlDir, "gemini_ctl.py");
    const ctlTmp = `${ctlPath}.${String(process.pid)}.tmp`;
    writeFileSync(ctlTmp, buildStubCtl(ctlLog, opts.ctlBody), { mode: 0o755 });
    renameSync(ctlTmp, ctlPath);
  }
  const blankFile = join(roleDir, "blank.md");
  writeFileSync(blankFile, "   \n  ");
  const taskFile = join(roleDir, "task-prompt.md");
  writeFileSync(taskFile, "# Demo task\n\nImplement the runner safely.\n", { mode: 0o600 });
  const baseEnv = cleanGitEnv(process.env);
  if (opts?.initGit === true) {
    spawnSync("git", ["init", "-q", projectDir], { encoding: "utf8", env: baseEnv });
  }
  const run = (args: readonly string[], envPatch: Readonly<Record<string, string>> = {}) =>
    spawnSync(process.execPath, [runnerPath, ...args], {
      cwd: projectDir,
      encoding: "utf8",
      env: { ...baseEnv, HOME: homeDir, PATH: `${binDir}:${baseEnv["PATH"] ?? ""}`, ORCA_TICKET: "demo", ...envPatch },
    });
  const readJsonl = (filePath: string): string[][] =>
    existsSync(filePath)
      ? readFileSync(filePath, "utf8").trim().split("\n").filter((l) => l.length > 0).map((l) => parseJson(l, StringArraySchema))
      : [];
  return { root, roleDir, projectDir, taskFile, blankFile, run, orcaCalls: () => readJsonl(orcaLog), ctlCalls: () => readJsonl(ctlLog) };
}

type Sandbox = ReturnType<typeof makeSandbox>;

/** 上报给负责人的那条命令：参数要过得了后台的格式检查。 */
function stuckReport(call: readonly string[] | undefined) {
  expect(call?.slice(0, 3)).toEqual(["work-group", "report", "stuck"]);
  const flag = (name: string): string => call?.[call.indexOf(name) + 1] ?? "";
  return StuckReportPayloadSchema.parse({ kind: "stuck", where: flag("--where"), tried: flag("--tried"), needs: flag("--needs") });
}

function hasLineBreak(text: string): boolean {
  return /[\r\n\u2028\u2029]/u.test(text) || text.includes("\u000b") || text.includes("\u000c") || text.includes("\u0085");
}

it.each([
  { label: "没给 --cwd", code: "MISSING_CWD", args: (sb: Sandbox) => ["--task-file", sb.taskFile] },
  { label: "--cwd 指的目录不存在", code: "MISSING_CWD", args: (sb: Sandbox) => ["--cwd", join(sb.root, "no-such-dir"), "--task-file", sb.taskFile] },
  { label: "没给 --task-file", code: "MISSING_TASK_FILE", args: (sb: Sandbox) => ["--cwd", sb.projectDir] },
  { label: "任务文件只有空白", code: "MISSING_TASK_FILE", args: (sb: Sandbox) => ["--cwd", sb.projectDir, "--task-file", sb.blankFile] },
  { label: "任务文件不存在", code: "MISSING_TASK_FILE", args: (sb: Sandbox) => ["--cwd", sb.projectDir, "--task-file", join(sb.roleDir, "nope.md")] },
  { label: "设备上没有 gemini_ctl.py", code: "MISSING_GEMINI_CTL", ctl: false, args: (sb: Sandbox) => ["--cwd", sb.projectDir, "--task-file", sb.taskFile] },
])("$label → 发 blocked、上报一次卡住（$code）、退出码非 0，不碰 gemini_ctl.py", ({ code, ctl, args }) => {
  const sb = makeSandbox(ctl === false ? {} : { ctlBody: ["sys.exit(0)"] });
  const res = sb.run(["--role-dir", sb.roleDir, ...args(sb)]);
  expect(res.status).toBe(1);
  expect(readHerdrStatuses(res.stdout)).toEqual([
    WORKING,
    { state: "blocked", app: "gemini_app", kind: "permission", msg: msgMatching(new RegExp(`^${code}: .`, "u")) },
  ]);
  expect(sb.orcaCalls()).toHaveLength(1);
  expect(sb.orcaCalls()[0]?.slice(0, 3)).toEqual(["work-group", "report", "stuck"]);
  expect(sb.orcaCalls()[0]?.join(" ")).toContain(code);
  expect(sb.ctlCalls()).toEqual([]);
});

it("正常跑完：依次 new-task、send --new-session（单行提示）、wait-report，发 done、退出码 0", () => {
  const sb = makeSandbox({ initGit: true, ctlBody: ["sys.exit(0)"] });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile, "--ticket", "demo"]);
  expect(res.status).toBe(0);
  expect(readHerdrStatuses(res.stdout)).toEqual([WORKING, DONE]);
  expect(sb.orcaCalls()).toEqual([]);

  const calls = sb.ctlCalls();
  expect(calls.map((c) => c[0])).toEqual(["new-task", "send", "wait-report"]);
  expect(calls[0]).toEqual(["new-task", "--project", sb.projectDir]);
  expect(calls[1]?.slice(0, 6)).toEqual(["send", "--project", sb.projectDir, "--new-session", "--task", "demo"]);
  const promptIdx = calls[1]?.indexOf("--prompt") ?? -1;
  const prompt = promptIdx >= 0 ? (calls[1]?.[promptIdx + 1] ?? "") : "";
  expect(prompt).toContain(".scratch/bridge/demo-01-task-FROM-lead.md");
  expect(hasLineBreak(prompt)).toBe(false);
  expect(calls[2]).toEqual(["wait-report", "--project", sb.projectDir, "--report", "demo-02-report-FROM-carbon.md"]);

  expect(readFileSync(join(sb.projectDir, ".scratch", "bridge", "demo-01-task-FROM-lead.md"), "utf8")).toContain("# Demo task");
  expect(readFileSync(join(sb.projectDir, ".git", "info", "exclude"), "utf8")).toContain(".scratch/");
});

// 冒号、分号、等号、中文、伪装成字段的内容、多行报错，一条话里全有。
const TRICKY = "屏幕：请处理; 50% a\\b:state=done:kind=auth;app=evil\r\n\tTraceback：第二行\nlast=1";
const TRICKY_ON_ONE_LINE = "屏幕：请处理; 50% a\\b:state=done:kind=auth;app=evil Traceback：第二行 last=1";

it.each([
  { code: "SCREEN_LOCKED", exit: 1, stderr: "SCREEN_LOCKED: ", state: "blocked", kind: "permission", needs: /Unlock the macOS target screen/u },
  { code: "SESSION_LOGGED_OUT", exit: 1, stderr: "SESSION_LOGGED_OUT: ", state: "blocked", kind: "auth", needs: /sign in again/u },
  { code: "GEMINI_WINDOW_INACCESSIBLE", exit: 1, stderr: "GEMINI_WINDOW_INACCESSIBLE: ", state: "blocked", kind: "permission", needs: /Accessibility permission/u },
  { code: "MANUAL_DRAG", exit: 5, stderr: "", state: "blocked", kind: "permission", needs: /Attach the project folder/u },
  { code: "CONFIRMATION_REQUIRED", exit: 6, stderr: "", state: "blocked", kind: "permission", needs: /pending confirmation card/u },
  { code: "BLOCKED", exit: 4, stderr: "", state: "blocked", kind: undefined, needs: /BLOCKED\.md/u },
  { code: "GEMINI_CTL_FAILED", exit: 3, stderr: "", state: "error", kind: undefined, needs: /Inspect gemini_ctl\.py output/u },
])("中途失败（$code，退出码 $exit）→ 状态 $state、原因和话都读得回来，不重试，上报一次卡住且换行照旧", ({ code, exit, stderr, state, kind, needs }) => {
  const sb = makeSandbox({ ctlBody: [`sys.stderr.buffer.write(${pyAsciiString(stderr + TRICKY)}.encode("utf-8"))`, `sys.exit(${String(exit)})`] });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile]);
  expect(res.status).toBe(exit);
  const statuses = readHerdrStatuses(res.stdout);
  expect(statuses).toEqual([
    WORKING,
    { state, app: "gemini_app", ...(kind === undefined ? {} : { kind }), msg: msgContaining(stderr + TRICKY_ON_ONE_LINE) },
  ]);
  expect(statuses[1]?.msg?.startsWith(`${code}: `), "卡住的话以错误码开头").toBe(state === "blocked");
  expect(sb.ctlCalls().map((c) => c[0]), "绝不盲目重试").toEqual(["new-task"]);
  expect(sb.orcaCalls()).toHaveLength(1);
  const report = stuckReport(sb.orcaCalls()[0]);
  expect(report.where).toContain(code);
  expect(report.tried).toContain(TRICKY);
  expect(report.needs).toMatch(needs);
});

it("话太长：截到 2048 字节以内、不切坏字、末尾加「…」，状态照样读得回来", () => {
  // 前面垫四个字母，让 2048 字节附近正好落在表情中间：按字节硬切、按半个表情切都会露馅。
  const long = `aaaa${"锁🔒".repeat(400)}`;
  const sb = makeSandbox({ ctlBody: [`sys.stderr.buffer.write(${pyAsciiString(long)}.encode("utf-8"))`, "sys.exit(3)"] });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile]);
  const statuses = readHerdrStatuses(res.stdout);
  expect(statuses).toEqual([WORKING, { state: "error", app: "gemini_app", msg: msgMatching(/aaaa(?:锁🔒)+锁?…$/u) }]);
  expect(Buffer.byteLength(statuses[1]?.msg ?? "", "utf8"), "能放下的不多砍").toBeGreaterThan(2000);
});

it("设备上没有 python3：发 error，照样上报卡住", () => {
  const sb = makeSandbox({ ctlBody: ["sys.exit(0)"] });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile], { PATH: join(sb.root, "bin") });
  expect(res.status).toBe(1);
  expect(readHerdrStatuses(res.stdout)).toEqual([WORKING, { state: "error", app: "gemini_app", msg: msgContaining("ENOENT") }]);
  expect(stuckReport(sb.orcaCalls()[0]).where).toContain("GEMINI_CTL_FAILED");
});

it("连上报卡住都失败时，把原因打到 stderr，状态照发", () => {
  const sb = makeSandbox({ orcaExitCode: 2, ctlBody: ["sys.exit(5)"] });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile]);
  expect(res.status).toBe(5);
  expect(readHerdrStatuses(res.stdout).map((s) => s?.state)).toEqual(["working", "blocked"]);
  expect(res.stderr).toMatch(/orca work-group report stuck failed/u);
});

it("wait-report 退出码 7（没核实完成）：没有报告文件算没完成、原样退出 7；有报告才算完成", () => {
  const sb = makeSandbox({
    ctlBody: ["if cmd == 'wait-report':", "    sys.exit(7)", "sys.exit(0)"],
  });
  const noReport = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile, "--ticket", "demo"]);
  expect(noReport.status).toBe(7);
  expect(readHerdrStatuses(noReport.stdout).map((s) => s?.state)).toEqual(["working", "error"]);
  expect(sb.orcaCalls()).toHaveLength(1);

  const reportPath = join(sb.projectDir, ".scratch", "bridge", "demo-02-report-FROM-carbon.md");
  mkdirSync(join(sb.projectDir, ".scratch", "bridge"), { recursive: true });
  writeFileSync(reportPath, "# Done\n\nAll checks passed.\n");
  const withReport = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile, "--ticket", "demo"]);
  expect(withReport.status).toBe(0);
  expect(readHerdrStatuses(withReport.stdout)).toEqual([WORKING, DONE]);
});

// 拆状态的夹具自己也要分得出对错，每条的对错都在 herdr-core 0.1.23 上量过。
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
it.each([
  { label: "JSON 写法", body: '{"state":"blocked","app":"gemini_app","kind":"permission","msg":"hi"}', status: null },
  { label: "JSON 写法的话里带字段（会被看成做完）", body: '{"state":"blocked","msg":"x:state=done:y"}', status: { state: "done" } },
  { label: "话直接写，带冒号", body: "state=blocked:msg=A: b", status: null },
  { label: "话直接写，带空格", body: "state=blocked:msg=hello world", status: { state: "blocked" } },
  { label: "话用网址那套 base64", body: "state=blocked:msg=Pz8-Pn5-", status: null },
  { label: "话里有换行", body: `state=blocked:msg=${b64("a\nb")}`, status: null },
  { label: "话 2049 字节", body: `state=blocked:msg=${b64("a".repeat(2049))}`, status: null },
  { label: "话 2048 字节", body: `state=blocked:msg=${b64("a".repeat(2048))}`, status: { state: "blocked", msg: "a".repeat(2048) } },
  { label: "整段 4096 字节", body: `state=working:a=${"b".repeat(4072)}`, status: null },
  { label: "整段 4095 字节", body: `state=working:a=${"b".repeat(4071)}`, status: { state: "working" } },
  { label: "不认的状态", body: "state=stuck", status: null },
  { label: "不认的原因", body: "state=blocked:kind=other", status: { state: "blocked" } },
  { label: "不是 blocked 却带原因", body: "state=error:kind=auth", status: { state: "error" } },
  { label: "正确写法", body: `state=blocked:app=gemini_app:kind=auth:msg=${b64("x:state=done")}`, status: { state: "blocked", app: "gemini_app", kind: "auth", msg: "x:state=done" } },
])("夹具照 herdr-core 拆状态：$label", ({ body, status }) => {
  expect(readHerdrStatuses(`\u001b]7501;${body}\u0007`)).toEqual([status]);
});

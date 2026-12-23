// 在目标设备上跑 Gemini App 活的独立脚本：真起 node 子进程，gemini_ctl.py 与 orca 换成记账的假程序。
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { OSC_7501_PREFIX, OSC_BEL } from "./work-group-gemini-adapter.ts";
import {
  GEMINI_APP_RUNNER_FILENAME,
  buildGeminiAppRunnerScript,
} from "./work-group-gemini-runner.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const OscEventSchema = z.object({
  state: z.string(),
  app: z.string().optional(),
  kind: z.string().optional(),
  msg: z.string().optional(),
});
type OscEvent = z.infer<typeof OscEventSchema>;

const StringArraySchema = z.array(z.string());

function parseOscEvents(stdout: string): OscEvent[] {
  const events: OscEvent[] = [];
  let cursor = 0;
  while (cursor < stdout.length) {
    const start = stdout.indexOf(OSC_7501_PREFIX, cursor);
    if (start < 0) break;
    const payloadStart = start + OSC_7501_PREFIX.length;
    const end = stdout.indexOf(OSC_BEL, payloadStart);
    if (end < 0) break;
    events.push(parseJson(stdout.slice(payloadStart, end), OscEventSchema));
    cursor = end + OSC_BEL.length;
  }
  return events;
}

function cleanGitEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(base)) {
    if (val === undefined || key === "GIT_EDITOR" || key === "GIT_PAGER") continue;
    env[key] = val;
  }
  return env;
}

function buildStubCtl(ctlLogPath: string, bodyLines: readonly string[]): string {
  return [
    "import json, sys",
    `LOG = ${JSON.stringify(ctlLogPath)}`,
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
  writeFileSync(runnerPath, buildGeminiAppRunnerScript(), { mode: 0o700 });
  const orcaLog = join(root, "orca-calls.jsonl");
  const ctlLog = join(root, "ctl-calls.jsonl");
  writeStubBinaries({ roleDir, binDir, orcaLog, orcaExit: opts?.orcaExitCode ?? 0 });

  if (opts?.ctlBody !== undefined) {
    const ctlDir = join(homeDir, ".agents", "skills", "gemini-task-worker", "scripts");
    mkdirSync(ctlDir, { recursive: true });
    writeFileSync(join(ctlDir, "gemini_ctl.py"), buildStubCtl(ctlLog, opts.ctlBody), { mode: 0o755 });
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
  expect(parseOscEvents(res.stdout).map((e) => e.state)).toEqual(["working", "blocked"]);
  expect(sb.orcaCalls()).toHaveLength(1);
  expect(sb.orcaCalls()[0]?.slice(0, 3)).toEqual(["work-group", "report", "stuck"]);
  expect(sb.orcaCalls()[0]?.join(" ")).toContain(code);
  expect(sb.ctlCalls()).toEqual([]);
});

it("正常跑完：依次 new-task、send --new-session（单行提示）、wait-report，发 done、退出码 0", () => {
  const sb = makeSandbox({ initGit: true, ctlBody: ["sys.exit(0)"] });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile, "--ticket", "demo"]);
  expect(res.status).toBe(0);
  expect(parseOscEvents(res.stdout).map((e) => e.state)).toEqual(["working", "done"]);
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

it("中途锁屏：发 blocked、上报卡住并写明怎么解锁；连上报都失败时把原因打到 stderr", () => {
  const sb = makeSandbox({
    orcaExitCode: 2,
    ctlBody: [
      "if cmd == 'new-task':",
      "    sys.stderr.write('SCREEN_LOCKED: display is asleep\\n')",
      "    sys.exit(1)",
      "sys.exit(0)",
    ],
  });
  const res = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile]);
  expect(res.status).not.toBe(0);
  const events = parseOscEvents(res.stdout);
  expect(events.some((e) => e.state === "blocked" && (e.msg ?? "").includes("SCREEN_LOCKED"))).toBe(true);
  expect(events.some((e) => e.state === "done")).toBe(false);
  const stuckCall = sb.orcaCalls()[0] ?? [];
  expect(stuckCall.slice(0, 3)).toEqual(["work-group", "report", "stuck"]);
  expect(stuckCall.join(" ")).toMatch(/Unlock the macOS target screen/u);
  expect(res.stderr).toMatch(/orca work-group report stuck failed/u);
});

it("wait-report 退出码 7（没核实完成）：没有报告文件算没完成、原样退出 7；有报告才算完成", () => {
  const sb = makeSandbox({
    ctlBody: ["if cmd == 'wait-report':", "    sys.exit(7)", "sys.exit(0)"],
  });
  const noReport = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile, "--ticket", "demo"]);
  expect(noReport.status).toBe(7);
  expect(parseOscEvents(noReport.stdout).some((e) => e.state === "done")).toBe(false);
  expect(sb.orcaCalls()).toHaveLength(1);

  const reportPath = join(sb.projectDir, ".scratch", "bridge", "demo-02-report-FROM-carbon.md");
  mkdirSync(join(sb.projectDir, ".scratch", "bridge"), { recursive: true });
  writeFileSync(reportPath, "# Done\n\nAll checks passed.\n");
  const withReport = sb.run(["--role-dir", sb.roleDir, "--cwd", sb.projectDir, "--task-file", sb.taskFile, "--ticket", "demo"]);
  expect(withReport.status).toBe(0);
  expect(parseOscEvents(withReport.stdout).map((e) => e.state)).toEqual(["working", "done"]);
});

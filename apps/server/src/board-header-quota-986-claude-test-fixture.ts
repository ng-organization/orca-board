// #986 验收测试夹具（#972 对话额度 4/4）第一半：隔离安装 + 假 Claude Code 进程。
// - 一次性临时根目录里摆好「模拟的使用者家目录」<root>/home（其下 .claude/ 是空的，代表本机 ~/.claude），
//   另起一个 ~/.claude 以外的账号目录 <home>/.claude-accounts/slot-2（复现 cswap run 把 CLAUDE_CONFIG_DIR 指走的场景），
//   账号目录里放使用者原有的 settings.json（含原状态栏命令、padding、refreshInterval 与别的字段）。
// - 隔离 ORCA_HOME 下搭托管安装布局 install/versions/v986/{bin/node, app} + install/current 软链（app 指回本仓库，
//   bin/node 指向当前 Node），再调真实 installClaudeStatusline 把包装脚本装进 <ORCA_HOME>/bin/orca-claude-statusline。
// - 假 Claude Code：终端里的 sh 起的一个 Node 进程，环境里 CLAUDE_CONFIG_DIR 指向账号目录；启动时把
//   sessions/<pid>.json 写进账号目录（真 Claude 的做法；传 skipSessionFile: true 时跳过写入，用于隔离对话服务定位兜底），收到测试指令时按 Claude Code 的跑法
//   读账号目录 settings.json 的 statusLine.command，用 /bin/bash -c 跑它、stdin 喂状态栏 JSON，原样交回 stdout/stderr 字节与退出码。
// - 只碰临时目录，不碰本机真实 Claude Code 设置与本机 bin 目录。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { installClaudeStatusline, resolveInstallPaths, resolveRuntimePaths, type InstallStatuslineOutcome } from "@orca-board/host-runtime";
import { z } from "zod";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** 使用者原有的状态栏脚本：读完 stdin 打出字节数与校验和（证明 stdin 原样送达）、带 ANSI 颜色与 OSC 8 链接、写一行 stderr、退出码 3。 */
const OWNER_STATUS_SCRIPT = [
  "#!/bin/bash",
  "input=$(cat)",
  "sum=$(printf '%s' \"$input\" | cksum | cut -d' ' -f1)",
  "printf '\\033[1;36mowner-status\\033[0m %s | bytes=%s sum=%s cols=%s \\033]8;;https://example.test/s\\033\\\\link\\033]8;;\\033\\\\\\n' \"$1\" \"${#input}\" \"$sum\" \"$COLUMNS\"",
  "printf 'second line \\342\\234\\223\\n'",
  "printf 'owner-status-stderr\\n' >&2",
  "exit 3",
  "",
].join("\n");

const FAKE_CLAUDE_SCRIPT = [
  'import { spawn } from "node:child_process";',
  'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'import { createInterface } from "node:readline";',
  "const configDir = process.env.CLAUDE_CONFIG_DIR;",
  'const skipSessionFile = process.argv[3] === "--skip-session-file";',
  "const writeSession = (sessionId) => {",
  '  mkdirSync(join(configDir, "sessions"), { recursive: true });',
  '  writeFileSync(join(configDir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: process.cwd(), startedAt: Date.now() }));',
  "};",
  'const statusCommand = () => JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")).statusLine.command;',
  "const run = (command, stdin, env) => new Promise((done) => {",
  '  const child = spawn("/bin/bash", ["-c", command], { cwd: process.cwd(), env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });',
  "  const out = []; const err = [];",
  '  child.stdout.on("data", (c) => out.push(c)); child.stderr.on("data", (c) => err.push(c)); child.stdin.on("error", () => {});',
  '  child.on("close", (code, signal) => done({ code, signal, stdout: Buffer.concat(out).toString("base64"), stderr: Buffer.concat(err).toString("base64") }));',
  '  child.stdin.end(Buffer.from(stdin, "base64"));',
  "});",
  'const reply = (msg) => process.stdout.write(`${JSON.stringify(msg)}\\n`);',
  "if (!skipSessionFile) writeSession(process.argv[2]);",
  'createInterface({ input: process.stdin }).on("line", async (line) => {',
  "  const msg = JSON.parse(line);",
  '  if (msg.op === "session") { if (!skipSessionFile) writeSession(msg.sessionId); reply({ id: msg.id }); return; }',
  "  const command = msg.command ?? statusCommand();",
  "  reply({ id: msg.id, ...(await run(command, msg.stdin, msg.env ?? {})) });",
  "});",
  "reply({ id: 0, pid: process.pid });",
  "",
].join("\n");

/** 只在测试里用：经 NODE_OPTIONS 预加载进桥接进程，把它的 Date.now 往前拨 ORCA_E2E_986_CLOCK_OFFSET_MS（与后台、页面的钟一起拨）。 */
const CLOCK_SHIFT_SCRIPT = [
  'const offset = Number(process.env.ORCA_E2E_986_CLOCK_OFFSET_MS ?? "0");',
  "if (Number.isFinite(offset) && offset !== 0) { const realNow = Date.now.bind(Date); Date.now = () => realNow() + offset; }",
  "",
].join("\n");

export interface ClaudeWorld986 {
  readonly root: string;
  readonly home: string;
  /** 本机 ~/.claude 的替身（后台的会话定位只看这里）。 */
  readonly ownerClaudeDir: string;
  /** ~/.claude 以外的账号目录（假 Claude 的 CLAUDE_CONFIG_DIR）。 */
  readonly accountDir: string;
  readonly settingsFile: string;
  readonly orcaHome: string;
  readonly stateDir: string;
  readonly wrapperFile: string;
  /** 使用者原有的 statusLine.command（安装前）。 */
  readonly ownerCommand: string;
  readonly settingsBefore: Readonly<Record<string, unknown>>;
  readonly install: InstallStatuslineOutcome;
  readonly clockShiftUrl: string;
  readonly fakeClaudeScript: string;
}

/** 模拟的邮箱与模拟的家目录路径（喂进状态栏 stdin，全链路都不该落盘或出现在接口里）。 */
export const SIM_EMAIL = "sim-owner-986@example.test";
export const SIM_HOME_PATH = "/Users/sim-owner-986/work/orca-board";

function writeExecutable(file: string, text: string): void {
  writeFileSync(file, text, { encoding: "utf8", mode: 0o755 });
}

function layOutManagedInstall(orcaHome: string): void {
  const versionDir = join(orcaHome, "install", "versions", "v986");
  mkdirSync(join(versionDir, "bin"), { recursive: true });
  symlinkSync(process.execPath, join(versionDir, "bin", "node"));
  symlinkSync(REPO_ROOT, join(versionDir, "app"));
  symlinkSync(join("versions", "v986"), join(orcaHome, "install", "current"));
}

/** 搭临时世界并调真实 installClaudeStatusline（--claude-config-dir 指到账号目录）。 */
export async function createClaudeWorld986(extraConfigToml: string): Promise<ClaudeWorld986> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-e2e-986-")));
  const home = join(root, "home");
  const [ownerClaudeDir, accountDir, orcaHome] = [join(home, ".claude"), join(home, ".claude-accounts", "slot-2"), join(root, "orca-home")];
  for (const dir of [ownerClaudeDir, accountDir, join(home, "bin"), join(orcaHome, "config"), join(root, "harness")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(orcaHome, "config", "config.toml"), extraConfigToml, { encoding: "utf8", mode: 0o600 });
  writeExecutable(join(home, "bin", "owner-status.sh"), OWNER_STATUS_SCRIPT);
  const ownerCommand = "~/bin/owner-status.sh --compact";
  const settingsBefore = {
    model: "opus", env: { DISABLE_TELEMETRY: "1" }, statusLine: { type: "command", command: ownerCommand, padding: 1, refreshInterval: 2 },
  };
  const settingsFile = join(accountDir, "settings.json");
  writeFileSync(settingsFile, `${JSON.stringify(settingsBefore, null, 2)}\n`, "utf8");
  layOutManagedInstall(orcaHome);
  const env = { ORCA_HOME: orcaHome, HOME: home, PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
  const installPaths = resolveInstallPaths({ env, homeDir: home });
  const runtimePaths = resolveRuntimePaths({ env, homeDir: home });
  const install = await installClaudeStatusline({ installPaths, runtimePaths, env, homeDir: home, claudeConfigDirOverride: accountDir });
  const clockShift = join(root, "harness", "clock-shift.mjs");
  writeFileSync(clockShift, CLOCK_SHIFT_SCRIPT, "utf8");
  const fakeClaudeScript = join(root, "harness", "fake-claude.mjs");
  writeFileSync(fakeClaudeScript, FAKE_CLAUDE_SCRIPT, "utf8");
  return {
    root, home, ownerClaudeDir, accountDir, settingsFile, orcaHome, stateDir: runtimePaths.stateDir, wrapperFile: installPaths.claudeStatuslineWrapperFile,
    ownerCommand, settingsBefore, install, clockShiftUrl: pathToFileURL(clockShift).href, fakeClaudeScript,
  };
}

export interface StatusRun986 {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export interface FakeClaude986 {
  /** 终端里的 sh（herdr 终端进程）。 */
  readonly terminalPid: number;
  /** 假 Claude Code 进程本身（by-pid 索引应以它为准）。 */
  readonly pid: number;
  /** 按 settings.json 的 statusLine.command 跑一次状态栏（command 给了就改跑它，用来对照原命令）。 */
  readonly status: (stdin: Buffer, options?: { readonly command?: string; readonly clockOffsetMs?: number }) => Promise<StatusRun986>;
  /** 同一进程里换会话（/clear）：改写账号目录下的 sessions/<pid>.json。 */
  readonly useSession: (sessionId: string) => Promise<void>;
  readonly kill: () => void;
}

const ReplySchema = z.looseObject({ id: z.number() });
const ReadySchema = z.object({ id: z.literal(0), pid: z.number().int().positive() });
const StatusReplySchema = z.object({ id: z.number(), code: z.number().nullable(), signal: z.string().nullable(), stdout: z.string(), stderr: z.string() });

function killQuietly(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
  }
}

function fakeClaudeEnv(world: ClaudeWorld986): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: world.home, CLAUDE_CONFIG_DIR: world.accountDir,
    TERM: "xterm-256color", COLUMNS: "117", LINES: "33", LANG: "en_US.UTF-8", TMPDIR: tmpdir(),
  };
}

/** 在 cwd 里起「终端 sh → 假 Claude Code」两层进程，等它报上自己的 pid。 */
export async function startFakeClaude(
  world: ClaudeWorld986,
  cwd: string,
  sessionId: string,
  startOptions?: { readonly skipSessionFile?: boolean },
): Promise<FakeClaude986> {
  const args = startOptions?.skipSessionFile === true ? [sessionId, "--skip-session-file"] : [sessionId];
  const shell: ChildProcess = spawn("/bin/sh", ["-c", '"$0" "$@"; exit $?', process.execPath, world.fakeClaudeScript, ...args], {
    cwd, env: fakeClaudeEnv(world), stdio: ["pipe", "pipe", "ignore"],
  });
  const waiting = new Map<number, (line: string) => void>();
  let nextId = 1;
  if (shell.stdout === null || shell.stdin === null) throw new Error("fake claude has no stdio pipes");
  const stdin = shell.stdin;
  createInterface({ input: shell.stdout }).on("line", (line) => {
    const { id } = parseJson(line, ReplySchema);
    waiting.get(id)?.(line);
    waiting.delete(id);
  });
  const ask = (msg: Readonly<Record<string, unknown>>): Promise<string> => {
    const id = nextId++;
    const answered = new Promise<string>((resolve) => { waiting.set(id, resolve); });
    stdin.write(`${JSON.stringify({ ...msg, id })}\n`);
    return answered;
  };
  const ready = parseJson(await new Promise<string>((resolve) => { waiting.set(0, resolve); }), ReadySchema);
  return {
    terminalPid: shell.pid ?? -1, pid: ready.pid,
    status: async (input, options) => {
      const env = options?.clockOffsetMs === undefined ? {} : { NODE_OPTIONS: `--import=${world.clockShiftUrl}`, ORCA_E2E_986_CLOCK_OFFSET_MS: String(options.clockOffsetMs) };
      const res = parseJson(await ask({ op: "status", stdin: input.toString("base64"), env, ...(options?.command !== undefined ? { command: options.command } : {}) }), StatusReplySchema);
      return { code: res.code, signal: res.signal, stdout: Buffer.from(res.stdout, "base64"), stderr: Buffer.from(res.stderr, "base64") };
    },
    useSession: async (next) => { await ask({ op: "session", sessionId: next }); },
    kill: () => { killQuietly(ready.pid); killQuietly(shell.pid); },
  };
}

export interface RateLimits986 {
  readonly fivePct: number;
  readonly fiveResetSec: number;
  readonly sevenPct: number;
  readonly sevenResetSec: number;
}

/** 照 Claude Code 状态栏 stdin 的真实字段拼一份 JSON：session_id、rate_limits 两个窗口，外加工作目录、对话记录路径、模型、费用，以及模拟邮箱与家目录路径。 */
export function statusLineStdin(world: ClaudeWorld986, cwd: string, sessionId: string, rates: RateLimits986): Buffer {
  return Buffer.from(JSON.stringify({
    hook_event_name: "Status", session_id: sessionId, cwd,
    transcript_path: join(world.accountDir, "projects", "-sim-owner-986-work", `${sessionId}.jsonl`),
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
    workspace: { current_dir: cwd, project_dir: SIM_HOME_PATH, added_dirs: [join(world.home, "notes")] },
    version: "2.1.326", output_style: { name: "default" },
    cost: { total_cost_usd: 1.234, total_duration_ms: 45_000, total_api_duration_ms: 2_300, total_lines_added: 156, total_lines_removed: 23 },
    exceeds_200k_tokens: false, account: { email_address: SIM_EMAIL, organization: "Sim Org" },
    rate_limits: {
      five_hour: { used_percentage: rates.fivePct, resets_at: rates.fiveResetSec },
      seven_day: { used_percentage: rates.sevenPct, resets_at: rates.sevenResetSec },
    },
  }), "utf8");
}

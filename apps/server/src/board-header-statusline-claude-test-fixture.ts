// 假 Claude Code：终端里的 sh 起的一个 Node 进程，环境里 CLAUDE_CONFIG_DIR 指向 ~/.claude 以外的账号目录（复现 cswap run 把配置目录指走）。
// - 启动时把 sessions/<pid>.json 写进账号目录（真 Claude 的做法）。后台能按进程的 CLAUDE_CONFIG_DIR 读到它，拿来当对话定位的兜底；
//   只想测 by-pid 索引的终端传 skipSessionFile: true，不写这个文件，把兜底隔开。
// - 收到测试指令时按 Claude Code 的跑法读账号目录 settings.json 的 statusLine.command，用 /bin/bash -c 跑它、stdin 喂状态栏 JSON。
// - 只碰临时目录，不碰本机真实 Claude Code 设置。
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { killGroupAtCleanup } from "./conversation-header-test-fixture.ts";

const FAKE_CLAUDE_SCRIPT = `
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const configDir = process.env.CLAUDE_CONFIG_DIR;
const skipSessionFile = process.argv[3] === "--skip-session-file";
const writeSession = (sessionId) => {
  if (skipSessionFile) return;
  mkdirSync(join(configDir, "sessions"), { recursive: true });
  const file = join(configDir, "sessions", process.pid + ".json"); // The backend reads only <pid>.json by exact name, so it never picks up the temp file.
  writeFileSync(file + ".tmp", JSON.stringify({ pid: process.pid, sessionId, cwd: process.cwd(), startedAt: Date.now() }));
  renameSync(file + ".tmp", file);
};
const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const runStatusLine = (stdin, env) => new Promise((done) => {
  const command = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")).statusLine.command;
  const child = spawn("/bin/bash", ["-c", command], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stdin.on("error", () => {});
  child.on("close", (code) => done({ code, stdout }));
  child.stdin.end(stdin);
});
writeSession(process.argv[2]);
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.op === "session") { writeSession(msg.sessionId); reply({ id: msg.id }); return; }
  reply({ id: msg.id, ...(await runStatusLine(msg.stdin, msg.env)) });
});
reply({ id: 0, pid: process.pid });
`;

/** 经 NODE_OPTIONS 预加载进桥接进程，把它的 Date.now 往前拨（与后台、页面的钟一起拨）。 */
const CLOCK_SHIFT_SCRIPT = `
const offset = Number(process.env.ORCA_E2E_CLOCK_OFFSET_MS);
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + offset;
`;

const ReplySchema = z.looseObject({ id: z.number() });
const ReadySchema = z.object({ id: z.literal(0), pid: z.number().int().positive() });
const StatusRunSchema = z.object({ id: z.number(), code: z.number().nullable(), stdout: z.string() });
type StatusRun = Omit<z.infer<typeof StatusRunSchema>, "id">;

export interface FakeClaudeOptions {
  /** 放脚本的临时目录。 */
  readonly root: string;
  readonly home: string;
  /** CLAUDE_CONFIG_DIR。 */
  readonly accountDir: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly skipSessionFile: boolean;
}

export interface FakeClaude {
  /** 终端里的 sh（herdr 终端进程）。 */
  readonly terminalPid: number;
  /** 假 Claude Code 进程本身（by-pid 索引以它为准）。 */
  readonly pid: number;
  /** 按 settings.json 的 statusLine.command 跑一次状态栏。 */
  readonly status: (stdin: string, clockOffsetMs: number) => Promise<StatusRun>;
  /** 同一进程里换会话（/clear）。 */
  readonly useSession: (sessionId: string) => Promise<void>;
}

/** 同一个 root 里每次启动都写一遍脚本，先起的进程可能正在读：只整份替换，不原地重写。 */
function writeScript(path: string, source: string): void {
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, source, "utf8");
  renameSync(temp, path);
}

/** 起「终端 sh → 假 Claude Code」两层进程，等它报上自己的 pid；两层同一个进程组，由 cleanupTelemetry 整组收。 */
export async function startFakeClaude(options: FakeClaudeOptions): Promise<FakeClaude> {
  const [script, clockShift] = [join(options.root, "fake-claude.mjs"), join(options.root, "clock-shift.mjs")];
  writeScript(script, FAKE_CLAUDE_SCRIPT);
  writeScript(clockShift, CLOCK_SHIFT_SCRIPT);
  const args = [script, options.sessionId, ...(options.skipSessionFile ? ["--skip-session-file"] : [])];
  const shell = spawn("/bin/sh", ["-c", '"$0" "$@"; exit $?', process.execPath, ...args], {
    cwd: options.cwd, detached: true, stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: options.home, CLAUDE_CONFIG_DIR: options.accountDir, TMPDIR: tmpdir() },
  });
  if (shell.pid !== undefined) killGroupAtCleanup(shell.pid);
  const waiting = new Map<number, (line: string) => void>();
  createInterface({ input: shell.stdout }).on("line", (line) => {
    const { id } = parseJson(line, ReplySchema);
    waiting.get(id)?.(line);
    waiting.delete(id);
  });
  let nextId = 1;
  const ask = (msg: Readonly<Record<string, unknown>>): Promise<string> => {
    const id = nextId++;
    const answered = new Promise<string>((resolve) => { waiting.set(id, resolve); });
    shell.stdin.write(`${JSON.stringify({ ...msg, id })}\n`);
    return answered;
  };
  const ready = parseJson(await new Promise<string>((resolve, reject) => {
    waiting.set(0, resolve);
    shell.once("error", reject);
    shell.once("exit", (code) => { reject(new Error(`fake claude exited early with code ${String(code)}`)); });
  }), ReadySchema);
  return {
    terminalPid: shell.pid ?? ready.pid, pid: ready.pid,
    status: async (stdin, clockOffsetMs) => {
      const env = clockOffsetMs === 0 ? {} : { NODE_OPTIONS: `--import=${pathToFileURL(clockShift).href}`, ORCA_E2E_CLOCK_OFFSET_MS: String(clockOffsetMs) };
      const { code, stdout } = parseJson(await ask({ op: "status", stdin, env }), StatusRunSchema);
      return { code, stdout };
    },
    useSession: async (sessionId) => { await ask({ op: "session", sessionId }); },
  };
}

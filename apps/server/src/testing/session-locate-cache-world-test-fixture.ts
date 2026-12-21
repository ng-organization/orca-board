// #1036 验收测试夹具（两家 AI 的现场）：在假主机上摆出 agy、Claude Code 的进程树和会话文件。
// - agy：终端进程是外层包装进程（agy-swap），它下面是 agy 进程；agy 进程开着 <数据目录>/presence/<会话编号>.lock，
//   对话文件在 <数据目录>/brain/<会话编号>/.system_generated/logs/transcript.jsonl；子代理是 agy 进程的子进程，开着自己的锁。
// - Claude Code：终端进程是 shell，它下面是 claude 进程；<claudeHome>/sessions/<claude 进程号>.json 写着会话编号，
//   对话文件在 <claudeHome>/projects/<工作目录改写>/<会话编号>.jsonl。
// 每段对话里放一个测试给的记号字样：接口载荷里出现它，就说明读到的是这段对话。
import { join } from "node:path";
import { encodeClaudeProjectDirName } from "../adapters/session-locator.ts";
import type { FakeHost } from "./session-locate-cache-host-test-fixture.ts";
import type { HarnessSpec } from "./session-locate-cache-test-fixture.ts";

/** 永远不会是活进程的进程号（超过 macOS、Linux 进程号上限）：给只在假进程表里出现、实现不该去问系统的子代理进程用。 */
export const NEVER_ALIVE_PID = 2_147_480_001;

function jsonLines(records: readonly unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

export function agyTurn(ownerText: string, replyText: string): string {
  return jsonLines([
    { step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>${ownerText}</USER_REQUEST>` },
    { step_index: 1, type: "PLANNER_RESPONSE", content: replyText },
  ]);
}

export function claudeTurn(ownerText: string, replyText: string): string {
  return jsonLines([
    { type: "user", timestamp: "2026-12-20T09:00:01.000Z", message: { content: ownerText } },
    { type: "assistant", timestamp: "2026-12-20T09:00:02.000Z", message: { content: [{ type: "text", text: replyText }] } },
  ]);
}

export interface AgyPids { readonly wrapper: number; readonly agy: number; readonly subagent: number }

export class AgyWorld {
  readonly dataDir: string;
  readonly pids: AgyPids;
  private readonly host: FakeHost;
  private readonly rootDir: string;
  private currentLock: string | null = null;

  constructor(host: FakeHost, rootDir: string, pids: AgyPids) {
    this.host = host;
    this.rootDir = rootDir;
    this.pids = pids;
    this.dataDir = join(rootDir, "agy-data", "antigravity-cli");
    host.addProcess({ pid: pids.wrapper, ppid: 1, comm: "agy-swap", argv: ["agy-swap", "run"] });
    host.addProcess({ pid: pids.agy, ppid: pids.wrapper, comm: "agy", argv: ["agy"] });
  }

  lockPath(sessionId: string): string { return join(this.dataDir, "presence", `${sessionId}.lock`); }
  transcriptPath(sessionId: string): string { return join(this.dataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"); }

  /** agy 进程开一段（新）会话：写锁文件和对话文件，进程只开着这一把锁；原来那把锁放掉并删掉。 */
  openSession(sessionId: string, transcript: string): void {
    if (this.currentLock !== null) this.host.removeFile(this.currentLock);
    this.currentLock = this.lockPath(sessionId);
    this.host.writeFile(this.currentLock, "");
    this.host.writeFile(this.transcriptPath(sessionId), transcript);
    this.host.setOpenFiles(this.pids.agy, [this.currentLock]);
  }

  append(sessionId: string, text: string): void { this.host.appendFile(this.transcriptPath(sessionId), text); }

  /** agy 起一个子代理：agy 进程下多一个子进程，开着子代理自己的锁，子代理也写自己的对话文件。 */
  startSubagent(sessionId: string, transcript: string): void {
    const lock = this.lockPath(sessionId);
    this.host.writeFile(lock, "");
    this.host.writeFile(this.transcriptPath(sessionId), transcript);
    this.host.addProcess({ pid: this.pids.subagent, ppid: this.pids.agy, comm: "agy", argv: ["agy", "subagent"] }, [lock]);
  }

  /** agy 进程退出：进程没了，它开着的锁文件也删了；外层包装进程还在。 */
  agyExits(): void {
    this.host.removeProcess(this.pids.agy);
    if (this.currentLock !== null) this.host.removeFile(this.currentLock);
    this.currentLock = null;
  }

  harnessSpec(): HarnessSpec {
    return {
      host: this.host, rootDir: this.rootDir, claudeHomeDir: join(this.rootDir, "claude-home"),
      terminal: { provider: "agy", rootPid: this.pids.wrapper, cwd: join(this.rootDir, "work"), foreground: { pid: this.pids.wrapper, name: "agy-swap", argv: ["agy-swap", "run"] } },
    };
  }
}

export interface ClaudePids { readonly shell: number; readonly claude: number }

export class ClaudeWorld {
  readonly claudeHomeDir: string;
  readonly cwd: string;
  readonly pids: ClaudePids;
  private readonly host: FakeHost;
  private readonly rootDir: string;

  constructor(host: FakeHost, rootDir: string, pids: ClaudePids) {
    this.host = host;
    this.rootDir = rootDir;
    this.pids = pids;
    this.claudeHomeDir = join(rootDir, "claude-home");
    this.cwd = join(rootDir, "work");
    host.addProcess({ pid: pids.shell, ppid: 1, comm: "zsh", argv: ["-zsh"] });
    host.addProcess({ pid: pids.claude, ppid: pids.shell, comm: "claude", argv: ["claude"] });
  }

  sessionFilePath(): string { return join(this.claudeHomeDir, "sessions", `${String(this.pids.claude)}.json`); }
  transcriptPath(sessionId: string): string { return join(this.claudeHomeDir, "projects", encodeClaudeProjectDirName(this.cwd), `${sessionId}.jsonl`); }

  /** claude 进程换到这段会话（新开、清空后的新会话或恢复的旧会话）：改写 <pid>.json 里的会话编号；给了内容就新写对话文件。 */
  useSession(sessionId: string, transcript?: string): void {
    this.host.writeFile(this.sessionFilePath(), JSON.stringify({ sessionId, pid: this.pids.claude, cwd: this.cwd }));
    if (transcript !== undefined) this.host.writeFile(this.transcriptPath(sessionId), transcript);
  }

  append(sessionId: string, text: string): void { this.host.appendFile(this.transcriptPath(sessionId), text); }

  /** claude 进程退出、终端退回 shell：进程没了，<pid>.json 也没了。 */
  exitToShell(): void {
    this.host.removeProcess(this.pids.claude);
    this.host.removeFile(this.sessionFilePath());
  }

  harnessSpec(): HarnessSpec {
    return {
      host: this.host, rootDir: this.rootDir, claudeHomeDir: this.claudeHomeDir,
      terminal: { provider: "claude_code", rootPid: this.pids.shell, cwd: this.cwd, foreground: { pid: this.pids.claude, name: "claude", argv: ["claude"] } },
    };
  }
}

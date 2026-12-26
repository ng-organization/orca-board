import { spawn } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { delimiter, join, sep } from "node:path";
import { findRealGitBinary } from "../../check-git-push.ts";
import { isExecutableFile } from "../../guard-shared.ts";
import { writeExecutableScript } from "./executable-script.ts";

export { writeExecutableScript };

const DEFAULT_POSIX_TOOLS = ["bash", "env", "dirname", "readlink", "cat"] as const;
const FALLBACK_SYSTEM_PATH = "/usr/bin:/bin";
const SIGTERM_GRACE_MS = 1_000;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const IS_WINDOWS = process.platform === "win32";

interface TrackedChild {
  readonly pid: number;
  readonly cwd: string;
  readonly home: string | undefined;
  readonly exited: Promise<void>;
  readonly isExited: () => boolean;
  readonly isLeaderExited: () => boolean;
}

const activeChildren = new Set<TrackedChild>();

const signalHandlers = new Map<NodeJS.Signals, () => void>();

function removeSignalForwarders(): void {
  for (const [signal, handler] of signalHandlers) {
    process.removeListener(signal, handler);
  }
  signalHandlers.clear();
}

function attachSignalForwarders(): void {
  if (signalHandlers.size > 0) return;
  for (const signal of FORWARDED_SIGNALS) {
    const handler = (): void => {
      for (const entry of activeChildren) {
        if (!IS_WINDOWS || !entry.isLeaderExited()) {
          signalProcessGroup(entry.pid, "SIGKILL");
        }
      }
      removeSignalForwarders();
      process.kill(process.pid, signal);
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
}

function belongsToDir(targetDir: string, candidate: string | undefined): boolean {
  if (candidate === undefined || candidate.length === 0) return false;
  const prefix = targetDir.endsWith(sep) ? targetDir : `${targetDir}${sep}`;
  return candidate === targetDir || candidate.startsWith(prefix);
}

/**
 * 向子进程组发信号（非 Windows 用 `-pid`，Windows 用 `pid`）。
 * 忽略无效进程号（`<= 0`）与已退出（`ESRCH`），返回是否实际发出信号。
 */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (pid <= 0) return false;
  const target = IS_WINDOWS ? pid : -pid;
  try {
    process.kill(target, signal);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") {
      return false;
    }
    throw err;
  }
}

async function waitForExit(entry: TrackedChild, timeoutMs: number): Promise<boolean> {
  if (entry.isExited()) return true;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<boolean>((resolveTimer) => {
    onAbort = (): void => {
      resolveTimer(false);
    };
    timeoutSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([entry.exited.then(() => true), timeout]);
  } finally {
    if (onAbort !== undefined) {
      timeoutSignal.removeEventListener("abort", onAbort);
    }
  }
}

async function stopTrackedChild(entry: TrackedChild): Promise<void> {
  if (entry.isExited()) return;
  if (IS_WINDOWS && entry.isLeaderExited()) return;
  if (!signalProcessGroup(entry.pid, "SIGTERM")) return;
  if (await waitForExit(entry, SIGTERM_GRACE_MS)) return;
  if (IS_WINDOWS && entry.isLeaderExited()) return;
  if (!signalProcessGroup(entry.pid, "SIGKILL")) return;
  await waitForExit(entry, SIGTERM_GRACE_MS);
}

/** 停掉 cwd 或 HOME 落在 `dir` 里、且仍未退出的子进程组：先发 SIGTERM，超时未退再发 SIGKILL。 */
export async function stopGuardProcesses(dir: string): Promise<void> {
  const targets = [...activeChildren].filter(
    (entry) => belongsToDir(dir, entry.cwd) || belongsToDir(dir, entry.home),
  );
  await Promise.all(targets.map(stopTrackedChild));
}

export async function runRealGit(
  realGitPath: string,
  cwd: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const res = await spawnCommand({ bin: realGitPath, args, cwd, env });
  if (res.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} 失败（exit=${String(res.code)}）：${res.stderr}`,
    );
  }
  return res.stdout.trim();
}

export async function commitTestFile(params: {
  readonly realGitPath: string;
  readonly repoDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileName: string;
  readonly content: string;
  readonly message: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
}): Promise<string> {
  await writeFile(join(params.repoDir, params.fileName), params.content, "utf8");
  await runRealGit(params.realGitPath, params.repoDir, ["add", params.fileName], params.env);
  await runRealGit(
    params.realGitPath,
    params.repoDir,
    [
      "-c",
      `user.name=${params.authorName ?? "Test"}`,
      "-c",
      `user.email=${params.authorEmail ?? "test@example.invalid"}`,
      "commit",
      "-q",
      "-m",
      params.message,
    ],
    params.env,
  );
  return runRealGit(params.realGitPath, params.repoDir, ["rev-parse", "HEAD"], params.env);
}

export async function createWarningGitDir(
  dir: string,
  realGitPath: string,
  warningText = "warning: simulated stderr",
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const warnGit = join(dir, "git");
  await writeExecutableScript(
    warnGit,
    `#!/usr/bin/env bash\necho "${warningText}" >&2\nexec "${realGitPath}" "$@"\n`,
  );
  return warnGit;
}

/**
 * 运行时拼装假 GitHub PAT，避免测试源码本身命中仓库的 gitleaks 扫描。
 */
export function buildFakeGitHubToken(): string {
  return [
    "ghp",
    "_",
    "FakeTest9",
    "AbCdEf1234",
    "GhIjKl5678",
    "MnOpQr90",
  ].join("");
}

/**
 * 运行时拼装假 Stripe 密钥（代表 gitleaks 151/221 条受尾随标点影响的内置规则）。
 */
export function buildFakeStripeKey(): string {
  return ["sk", "_live_", "FakeStripeKey1234567890AbCdEf"].join("");
}

export function buildFakePrivateConfigToml(): string {
  return [
    "[[rules]]",
    'id = "fake-private-codename"',
    'description = "测试用假私人代号"',
    `regex = '''(?i)\\bfake-private-codename-xyz99\\b'''`,
    "",
    "[[rules]]",
    'id = "fake-private-host"',
    'description = "测试用假机器名"',
    `regex = '''(?i)\\bfake-host-alpha-88\\b'''`,
    "",
  ].join("\n");
}

export function spawnCommand(params: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
}): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(params.bin, params.args, {
      cwd: params.cwd,
      env: params.env,
      detached: !IS_WINDOWS,
      stdio: [params.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let resolveExited: (() => void) | undefined;
    let exitedFlag = false;
    let leaderExitedFlag = false;
    const tracked: TrackedChild | undefined =
      child.pid !== undefined
        ? {
            pid: child.pid,
            cwd: params.cwd,
            home: params.env["HOME"],
            exited: new Promise<void>((done) => {
              resolveExited = done;
            }),
            isExited: () => exitedFlag,
            isLeaderExited: () => leaderExitedFlag,
          }
        : undefined;
    if (tracked !== undefined) {
      activeChildren.add(tracked);
      attachSignalForwarders();
    }
    const markExited = (): void => {
      if (tracked !== undefined && !exitedFlag) {
        exitedFlag = true;
        leaderExitedFlag = true;
        activeChildren.delete(tracked);
        if (activeChildren.size === 0) {
          removeSignalForwarders();
        }
        resolveExited?.();
      }
    };
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c));
    child.on("exit", () => {
      leaderExitedFlag = true;
    });
    child.on("error", (err) => {
      markExited();
      rejectPromise(err);
    });
    child.on("close", (code) => {
      markExited();
      resolvePromise({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    if (params.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // 子进程提前退出时忽略 EPIPE
      });
      child.stdin.end(params.stdin);
    }
  });
}

async function findExecutableInPath(
  name: string,
  pathValue: string | undefined,
): Promise<string | null> {
  for (const dir of (pathValue ?? "").split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * 构造隔离的工具目录，只符号链接测试显式需要的可执行文件（不继承本机 PATH，
 * 避免本机 ~/.local/bin 里的 git/gh 替身或系统 gh 混入测试环境）。
 */
export async function createIsolatedToolBin(params: {
  readonly dir: string;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly includeGit?: boolean;
  readonly includeGitleaks?: boolean;
}): Promise<{
  readonly binDir: string;
  readonly realGitPath: string | null;
  readonly gitleaksPath: string | null;
}> {
  await mkdir(params.dir, { recursive: true });

  const searchPath = [params.hostEnv["PATH"] ?? "", FALLBACK_SYSTEM_PATH]
    .filter((p) => p.length > 0)
    .join(delimiter);

  for (const tool of DEFAULT_POSIX_TOOLS) {
    const found = await findExecutableInPath(tool, searchPath);
    if (found === null) {
      throw new Error(`测试环境未找到基础命令：${tool}`);
    }
    await symlink(found, join(params.dir, tool));
  }
  await symlink(process.execPath, join(params.dir, "node"));

  let realGitPath: string | null = null;
  if (params.includeGit === true) {
    realGitPath = await findRealGitBinary({ env: params.hostEnv });
    if (realGitPath === null) {
      throw new Error("测试环境未找到真 git");
    }
    await symlink(realGitPath, join(params.dir, "git"));
  }

  let gitleaksPath: string | null = null;
  if (params.includeGitleaks === true) {
    const explicit = params.hostEnv["ORCA_BOARD_GITLEAKS_BIN"]?.trim();
    if (explicit !== undefined && explicit.length > 0 && (await isExecutableFile(explicit))) {
      gitleaksPath = explicit;
    } else {
      gitleaksPath = await findExecutableInPath("gitleaks", params.hostEnv["PATH"]);
    }
    if (gitleaksPath === null) {
      throw new Error("测试环境未找到 gitleaks");
    }
    await symlink(gitleaksPath, join(params.dir, "gitleaks"));
  }

  return { binDir: params.dir, realGitPath, gitleaksPath };
}

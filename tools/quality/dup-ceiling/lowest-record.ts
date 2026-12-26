// 主干到过的最低测试重复率，记在远端单独一个 git 引用里（#1320）。读不要令牌，本机和 GitHub 上走同一条路。
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { killChildProcessGroup, type KillChildGroupOutcome } from "@orca-board/leak-scan";
import { formatUnknownError } from "../check-shared.ts";
import { formatLowestRecord, parseLowestRecord, type LowestDupReading } from "./dup-ceiling.ts";

/**
 * 不在 refs/heads、refs/tags 下，推它不触发任何检查。
 *
 * 以后有意改 jscpd-tests.json 的口径（比如多扫一类文件）、实测因此跳高时，旧记录会一直卡红，要重置：
 * 有权限的人跑 `git push origin :refs/orca-board/lowest-test-dup`，再重跑那张 PR 的检查，尽快合入。
 * 删掉以后、合入以前，别的合入会按旧口径把记录写回来；合入后看一眼，被写回来了就再删一次，下次合入重新记。
 */
export const LOWEST_DUP_REF = "refs/orca-board/lowest-test-dup";
export const LOWEST_READ_TIMEOUT_MS = 10_000;

const RECORD_FILE = "lowest-test-dup.json";
const REMOTE = "origin";
const WRITE_STEP_TIMEOUT_MS = 60_000;
const MAX_WRITE_ATTEMPTS = 5;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** 不许停下来问密码：终端、图形弹窗、ssh 各关一处；另起会话（detached）后 ssh 也够不着终端。 */
const NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
} as const;

const RECORDER_IDENTITY = {
  GIT_AUTHOR_NAME: "github-actions[bot]",
  GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  GIT_COMMITTER_NAME: "github-actions[bot]",
  GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
} as const;

interface GitCall {
  readonly cwd: string;
  /** 到这个时刻（毫秒时间戳）还没完就收掉。 */
  readonly deadline: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
}

interface GitOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cleanupError?: string | undefined;
}

interface RemoteRecord {
  /** 远端引用现在指着谁；没有这个引用、或者没问到，是 null。 */
  readonly oid: string | null;
  readonly reading: LowestDupReading;
}

/** git 会再起 git-remote-https、ssh；只杀外层，它们会留着占住连接，所以整组一起收。 */
function killGitGroup(child: ChildProcess): KillChildGroupOutcome {
  return killChildProcessGroup(child.pid, () => child.kill("SIGKILL"));
}

/**
 * git 单独成组，终端的 Ctrl-C 传不到它，得自己转：先收掉它，再让本进程照常被中断。返回的函数撤掉转发。
 * 要在起 git 之前装：先起后装，信号落在中间就按默认处理直接结束本进程，git 那组没人收。
 */
function killGitGroupOnSignal(startedGit: () => ChildProcess | undefined): () => void {
  const stop = (): void => {
    for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    const child = startedGit();
    if (child !== undefined) {
      const killRes = killGitGroup(child);
      if (!killRes.ok) process.stderr.write(`[dup-ceiling] ${killRes.reason}\n`);
    }
    stop();
    process.kill(process.pid, signal);
  };
  for (const signal of FORWARDED_SIGNALS) process.once(signal, onSignal);
  return stop;
}

/** git 的报错会带上远端网址，有人把令牌写在网址里：@ 前那段一律抹掉。 */
function dropUrlCredentials(text: string): string {
  return text.replace(/(:\/\/)[^/\s]*@/gu, "$1");
}

function spawnGit(
  args: readonly string[],
  call: GitCall,
  stopForwarding: () => void,
): ChildProcessByStdio<Writable, Readable, Readable> {
  try {
    return spawn("git", args, {
      cwd: call.cwd,
      env: { ...process.env, ...NO_PROMPT_ENV, ...call.env },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    stopForwarding();
    throw err;
  }
}

function runGit(args: readonly string[], call: GitCall): Promise<GitOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const started: { git?: ChildProcess } = {};
    const stopForwarding = killGitGroupOnSignal(() => started.git);
    const child = spawnGit(args, call, stopForwarding);
    started.git = child;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let cleanupError: string | undefined;
    const settle = (code: number | null): void => {
      clearTimeout(timer);
      stopForwarding();
      resolvePromise({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: dropUrlCredentials(Buffer.concat(stderr).toString("utf8").trim()),
        timedOut,
        ...(cleanupError !== undefined ? { cleanupError } : {}),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      const killRes = killGitGroup(child);
      if (!killRes.ok) {
        cleanupError = killRes.scope === "child"
          ? `无法收掉子进程（${killRes.reason}）`
          : `无法收掉进程组（${killRes.reason}）`;
      }
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null);
    }, Math.max(1, call.deadline - Date.now()));
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      stopForwarding();
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (!timedOut) settle(code);
    });
    child.stdin.on("error", () => {
      // git 没读完就退出时会有 EPIPE；成没成看退出码。
    });
    child.stdin.end(call.stdin);
  });
}

function unread(kind: "unreachable" | "timeout", reason: string): RemoteRecord {
  return { oid: null, reading: { ok: false, kind, reason } };
}

function unreadFrom(step: string, res: GitOutcome): RemoteRecord {
  if (res.timedOut) {
    const suffix = res.cleanupError !== undefined ? `（${res.cleanupError}）` : "";
    return unread("timeout", `${step}超过时限${suffix}`);
  }
  const detail = res.stderr.length > 0 ? res.stderr : `git 退出码 ${String(res.code)}`;
  return unread("unreachable", `${step}失败：${detail}`);
}

/** 先问引用指着谁，再按提交号取内容：不建本地引用、不写 FETCH_HEAD；本机已有那个提交就不再取。 */
async function readRemoteRecord(cwd: string, timeoutMs: number): Promise<RemoteRecord> {
  const call: GitCall = { cwd, deadline: Date.now() + timeoutMs };
  const listed = await runGit(["ls-remote", "--quiet", REMOTE, LOWEST_DUP_REF], call);
  if (listed.code !== 0) return unreadFrom("查远端的记录", listed);
  const line = listed.stdout.split("\n").find((entry) => entry.endsWith(`\t${LOWEST_DUP_REF}`));
  const oid = line?.split("\t")[0];
  if (oid === undefined) {
    return { oid: null, reading: { ok: false, kind: "no-record", reason: `远端没有 ${LOWEST_DUP_REF}` } };
  }

  const present = await runGit(["cat-file", "-e", oid], call);
  if (present.timedOut) return unreadFrom("看本机有没有记录", present);
  if (present.code !== 0) {
    const fetchArgs = [
      "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules",
      REMOTE, oid,
    ];
    const fetched = await runGit(fetchArgs, call);
    if (fetched.code !== 0) return unreadFrom("取远端的记录", fetched);
  }

  const shown = await runGit(["cat-file", "blob", `${oid}:${RECORD_FILE}`], call);
  if (shown.timedOut) return unreadFrom("读记录的内容", shown);
  if (shown.code !== 0) {
    return { oid, reading: { ok: false, kind: "bad-content", reason: `记录里没有 ${RECORD_FILE}` } };
  }
  return { oid, reading: parseLowestRecord(shown.stdout) };
}

/** 任何情况都不抛错：读不到只是用回文件里的数。 */
export async function readLowestRecord(options: {
  readonly cwd: string;
  readonly timeoutMs?: number;
}): Promise<LowestDupReading> {
  try {
    return (await readRemoteRecord(options.cwd, options.timeoutMs ?? LOWEST_READ_TIMEOUT_MS)).reading;
  } catch (err: unknown) {
    return { ok: false, kind: "unreachable", reason: `git 没跑起来：${formatUnknownError(err)}` };
  }
}

/** 令牌只经环境变量交给 git，而且只对 GitHub 自己的网址生效；命令行参数和报错里都没有它。 */
function pushAuthEnv(): Readonly<Record<string, string>> {
  const token = process.env["GITHUB_TOKEN"]?.trim() ?? "";
  if (token.length === 0) return {};
  const server = process.env["GITHUB_SERVER_URL"] ?? "https://github.com";
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

async function gitOrThrow(step: string, args: readonly string[], call: Omit<GitCall, "deadline">): Promise<string> {
  const res = await runGit(args, { ...call, deadline: Date.now() + WRITE_STEP_TIMEOUT_MS });
  if (res.code === 0) return res.stdout.trim();
  const cleanup = res.cleanupError !== undefined ? `（${res.cleanupError}）` : "";
  throw new Error(`${step}${res.timedOut ? "超过时限" : "失败"}${cleanup}：${res.stderr}`);
}

/** 做一个没有父提交、只装着记录文件的提交，不碰工作目录、暂存区和 HEAD。 */
async function createRecordCommit(cwd: string, percentage: number): Promise<string> {
  const blob = await gitOrThrow("存记录内容", ["hash-object", "-w", "--stdin"], {
    cwd, stdin: formatLowestRecord(percentage),
  });
  const tree = await gitOrThrow("存记录目录", ["mktree"], { cwd, stdin: `100644 blob ${blob}\t${RECORD_FILE}\n` });
  return gitOrThrow("存记录提交", ["commit-tree", tree, "-m", "Record lowest test duplication"], {
    cwd, env: RECORDER_IDENTITY,
  });
}

/**
 * 比远端的记录低才写。推的时候带上「读到的是谁」，中间被别人换过就推不上去，重读再比一次；
 * 次数用完、连不上、没权限都抛错。
 */
export async function writeLowestRecord(options: {
  readonly cwd: string;
  readonly percentage: number;
}): Promise<{ readonly wrote: boolean; readonly lowest: number }> {
  const { cwd, percentage } = options;
  let lastPush: { readonly expected: string | null; readonly error: unknown } | null = null;
  let commit: string | null = null;
  for (let attempt = 0; ; attempt += 1) {
    const { oid, reading } = await readRemoteRecord(cwd, WRITE_STEP_TIMEOUT_MS);
    if (!reading.ok && (reading.kind === "unreachable" || reading.kind === "timeout")) {
      throw new Error(`写之前没读到远端的记录：${reading.reason}`);
    }
    if (reading.ok && reading.percentage <= percentage) return { wrote: false, lowest: reading.percentage };
    // 远端没被别人换过却推不上去，是没权限之类的，重试也没用。
    if (lastPush !== null && (lastPush.expected === oid || attempt >= MAX_WRITE_ATTEMPTS)) throw lastPush.error;
    commit ??= await createRecordCommit(cwd, percentage);
    const lease = `--force-with-lease=${LOWEST_DUP_REF}:${oid ?? ""}`;
    try {
      await gitOrThrow("推记录", ["push", "--quiet", lease, REMOTE, `${commit}:${LOWEST_DUP_REF}`], {
        cwd, env: pushAuthEnv(),
      });
      return { wrote: true, lowest: percentage };
    } catch (error: unknown) {
      lastPush = { expected: oid, error };
    }
  }
}

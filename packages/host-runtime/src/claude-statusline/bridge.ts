import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { resolve } from "node:path";
import { dumpQuotaQuietly } from "./bridge-quota-dump.ts";

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SIGTERM_GRACE_MS = 1_000;
const INTERNAL_ENV_KEYS = [
  "ORCA_CLAUDE_STATUSLINE_PREV_CMD",
  "ORCA_CLAUDE_STATUSLINE_STATE_DIR",
  "ORCA_CLAUDE_STATUSLINE_WRAPPER",
  "ORCA_STATUSLINE_SHELL",
] as const;

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) {
      const code = err.code;
      if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return false;
    }
    throw err;
  }
}

function resolveDownstreamShell(): string {
  const raw = process.env["ORCA_STATUSLINE_SHELL"];
  if (typeof raw === "string" && raw.length > 0 && isExecutable(raw)) {
    return raw;
  }
  return isExecutable("/bin/bash") ? "/bin/bash" : "/bin/sh";
}

function unquoteOuter(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replaceAll("'\\''", "'");
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

type CanonicalPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

function canonicalOrResolved(filePath: string): CanonicalPathResult {
  let abs: string;
  try {
    abs = resolve(filePath);
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { ok: true, path: realpathSync(abs) };
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return { ok: true, path: abs };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function commandPointsToWrapper(prevCmd: string, wrapperPath: string): boolean {
  if (wrapperPath.length === 0 || prevCmd.trim().length === 0) return false;
  const candidate = unquoteOuter(prevCmd);
  if (candidate === wrapperPath) return true;
  const resolvedCandidate = canonicalOrResolved(candidate);
  const resolvedWrapper = canonicalOrResolved(wrapperPath);
  if (!resolvedCandidate.ok || !resolvedWrapper.ok) return false;
  return resolvedCandidate.path === resolvedWrapper.path;
}

function buildChildEnv(): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of INTERNAL_ENV_KEYS) {
    Reflect.deleteProperty(childEnv, key);
  }
  childEnv["ORCA_CLAUDE_STATUSLINE_ACTIVE"] = "1";
  return childEnv;
}

function signalNumberOf(signal: NodeJS.Signals | null): number {
  if (signal === null) return 15;
  const num = osConstants.signals[signal];
  return typeof num === "number" ? num : 15;
}

function killSinglePid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ESRCH" || err.code === "EPERM")) {
      return;
    }
    throw err;
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return;
    if (err instanceof Error && "code" in err && err.code === "EPERM") {
      killSinglePid(pid, signal);
      return;
    }
    throw err;
  }
}

function isIgnorablePipeError(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  return err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED";
}

function startStdinCollector(onChunk: (chunk: Buffer) => void, onEnd: () => void): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflowed = false;
  let settled = false;

  return new Promise<Buffer | null>((resolveDone) => {
    const finish = (): void => {
      if (settled) return;
      settled = true;
      onEnd();
      resolveDone(overflowed ? null : Buffer.concat(chunks));
    };
    process.stdin.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      onChunk(buf);
      if (overflowed) return;
      totalBytes += buf.length;
      if (totalBytes > MAX_BUFFER_BYTES) {
        overflowed = true;
        chunks.length = 0;
      } else {
        chunks.push(buf);
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function installSignalForwarders(
  child: ChildProcessWithoutNullStreams,
  onTerminating: (signal: NodeJS.Signals) => void,
): void {
  let terminating = false;
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => {
      if (terminating) return;
      terminating = true;
      onTerminating(sig);
      killProcessGroup(child.pid, sig);
      const timer = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
        process.exit(128 + signalNumberOf(sig));
      }, SIGTERM_GRACE_MS);
      timer.unref();
    });
  }
}

function attachDownstreamPipes(
  child: ChildProcessWithoutNullStreams,
): { readonly isStdinBroken: () => boolean; readonly markStdinBroken: () => void } {
  let childStdinBroken = false;
  let stdoutClosed = false;

  process.stdout.on("error", (err: unknown) => {
    if (!isIgnorablePipeError(err)) return;
    stdoutClosed = true;
    killProcessGroup(child.pid, "SIGTERM");
    process.exit(0);
  });
  process.stderr.on("error", (err: unknown) => {
    if (!isIgnorablePipeError(err)) return;
  });
  child.stdin.on("error", (err: unknown) => {
    childStdinBroken = true;
    if (!isIgnorablePipeError(err)) return;
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (!stdoutClosed) process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
  });

  return {
    isStdinBroken: () => childStdinBroken,
    markStdinBroken: () => {
      childStdinBroken = true;
    },
  };
}

function forwardStdinToChild(
  child: ChildProcessWithoutNullStreams,
  pipeState: { readonly isStdinBroken: () => boolean; readonly markStdinBroken: () => void },
): Promise<Buffer | null> {
  return startStdinCollector(
    (buf) => {
      if (pipeState.isStdinBroken() || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.write(buf);
      } catch (err: unknown) {
        pipeState.markStdinBroken();
        if (!isIgnorablePipeError(err)) throw err;
      }
    },
    () => {
      if (pipeState.isStdinBroken() || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.end();
      } catch (err: unknown) {
        pipeState.markStdinBroken();
        if (!isIgnorablePipeError(err)) throw err;
      }
    },
  );
}

async function runWithDownstream(prevCmd: string, stateDir: string): Promise<number> {
  const child = spawn(resolveDownstreamShell(), ["-c", prevCmd], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildChildEnv(),
  });
  const pipeState = attachDownstreamPipes(child);
  let terminatedBySignal: NodeJS.Signals | null = null;
  const getTerminatedSignal = (): NodeJS.Signals | null => terminatedBySignal;
  installSignalForwarders(child, (sig) => {
    terminatedBySignal = sig;
  });
  const stdinDone = forwardStdinToChild(child, pipeState);
  const exitResult = await new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.on("error", () => {
        resolveExit({ code: 127, signal: null });
      });
      child.on("close", (code, signal) => {
        resolveExit({ code, signal });
      });
    },
  );
  const sig = getTerminatedSignal();
  if (sig !== null) return 128 + signalNumberOf(sig);
  const rawBuffer = await stdinDone;
  await dumpQuotaQuietly(rawBuffer, stateDir);
  if (exitResult.signal !== null) return 128 + signalNumberOf(exitResult.signal);
  return exitResult.code ?? 0;
}

async function main(): Promise<void> {
  const prevCmd = process.env["ORCA_CLAUDE_STATUSLINE_PREV_CMD"] ?? "";
  const stateDir = process.env["ORCA_CLAUDE_STATUSLINE_STATE_DIR"] ?? "";
  const wrapperPath = process.env["ORCA_CLAUDE_STATUSLINE_WRAPPER"] ?? "";

  if (
    process.env["ORCA_CLAUDE_STATUSLINE_ACTIVE"] === "1" ||
    commandPointsToWrapper(prevCmd, wrapperPath)
  ) {
    process.exitCode = 0;
    return;
  }
  if (prevCmd.length === 0) {
    const rawBuffer = await startStdinCollector(() => undefined, () => undefined);
    await dumpQuotaQuietly(rawBuffer, stateDir);
    process.exitCode = 0;
    return;
  }
  const code = await runWithDownstream(prevCmd, stateDir);
  if (process.exitCode === undefined) {
    process.exitCode = code;
  }
}

await main();

import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { sanitizeGitEnv, type GitAliasLookupFn } from "@orca-board/outbound-args";
import type { PrePushUpdate, ScanVirtualFile } from "@orca-board/leak-scan";
import { stripInjectedHooksPathParam } from "./git-push-args.ts";
import { REINSTALL_SHIMS_HINT, stripShimInternalEnv } from "./shim-config.ts";
import {
  checkGitPushOwnerQuotes,
  formatOwnerQuoteGuardFailure,
} from "../owner-quote/owner-quote-guard.ts";
import { isExecutableFile } from "../scan/fs-binary.ts";
import { scanVirtualFilesWithGitleaks } from "../scan/virtual-scan.ts";
import {
  DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
  isIgnorableFsProbeError,
  type LinesScanResult,
} from "../scan/types.ts";

export function createGitAliasConfigLookup(
  realGit: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): GitAliasLookupFn {
  const cleanEnv = sanitizeGitEnv(env, "guard");
  return async ({ lookupArgs }) => {
    const res = await captureStdout(realGit, lookupArgs, cwd, cleanEnv);
    if (res.exitCode === 0) {
      return { kind: "found", value: res.stdout.replace(/\r?\n$/u, "") };
    }
    if (res.exitCode === 1) return { kind: "not_found" };
    return { kind: "error", message: `git config 退出码 ${String(res.exitCode)}` };
  };
}

function formatPrePushScanFailure(outcome: LinesScanResult): string | null {
  if (outcome.kind === "clean") return null;
  if (outcome.kind === "missing_binary") {
    return `已拦下 git push：未找到 gitleaks，无法检查密钥和隐私。${REINSTALL_SHIMS_HINT}\n`;
  }
  if (outcome.kind === "error") {
    return `已拦下 git push：${outcome.message}，不能查就不推。\n`;
  }
  return [
    `已拦下 git push：gitleaks 检出 ${String(outcome.findings.length)} 处疑似密钥或隐私，请修改提交后再推：`,
    ...outcome.findings,
    "",
  ].join("\n");
}

export async function runPrePushLeakAndQuoteChecks(params: {
  readonly files: readonly ScanVirtualFile[];
  readonly updates: readonly PrePushUpdate[];
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly realGitPath: string;
  readonly cwd: string;
  readonly gitEnv: Readonly<Record<string, string | undefined>>;
  readonly guardEnv: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly gitleaksBin: string;
  readonly privateConfigPath: string;
}): Promise<string | null> {
  // 先完成 gitleaks 扫描，再执行同步的原话库检查，避免原话库冷建或等锁阻塞事件循环把 gitleaks 误报成超时。
  const gitleaksOutcome = await scanVirtualFilesWithGitleaks({
    files: params.files,
    env: params.guardEnv,
    gitleaksBin: params.gitleaksBin,
    privateConfigPath: params.privateConfigPath,
    timeoutMs: DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
  });
  const quoteOutcome = await checkGitPushOwnerQuotes({
    updates: params.updates,
    remoteName: params.remoteName,
    remoteUrl: params.remoteUrl,
    gitBin: params.realGitPath,
    cwd: params.cwd,
    gitEnv: params.gitEnv,
    guardEnv: params.guardEnv,
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
  });
  const failures = [
    formatPrePushScanFailure(gitleaksOutcome)?.trimEnd(),
    formatOwnerQuoteGuardFailure({ summary: "git push", actionVerb: "推", outcome: quoteOutcome }),
  ].filter((msg): msg is string => msg !== undefined && msg !== null && msg.length > 0);
  return failures.length > 0 ? `${failures.join("\n\n")}\n` : null;
}

export function captureStdout(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => {
      resolvePromise({ exitCode: 1, stdout: "" });
    });
    child.on("close", (code) => {
      resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

export function spawnInherited(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  stdinBytes?: Buffer,
): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: [stdinBytes === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise(signal !== null ? 128 : (code ?? 1));
    });
    if (stdinBytes !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // 子进程提前退出时跳过 EPIPE，由 close 事件返回退出码
      });
      child.stdin.end(stdinBytes);
    }
  });
}

export async function chainRepoPrePushHook(params: {
  readonly hookArgs: readonly string[];
  readonly stdinBytes: Buffer;
  readonly hookScriptPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
}): Promise<number> {
  if (params.env["ORCA_BOARD_PUSH_SKIP_REPO_HOOK"] === "1") return 0;

  const origHook = params.env["ORCA_BOARD_ORIG_PRE_PUSH_HOOK"]?.trim();
  if (origHook === undefined || origHook.length === 0) return 0;
  if (!(await isExecutableFile(origHook))) return 0;

  try {
    if ((await realpath(origHook)) === (await realpath(params.hookScriptPath))) return 0;
  } catch (err: unknown) {
    if (isIgnorableFsProbeError(err)) return 0;
    throw err;
  }

  const cleanEnv = stripShimInternalEnv(params.env);
  const injectedDir = params.env["ORCA_BOARD_INJECTED_HOOKS_DIR"];
  if (injectedDir !== undefined && injectedDir.length > 0) {
    const restored = stripInjectedHooksPathParam(cleanEnv["GIT_CONFIG_PARAMETERS"], injectedDir);
    if (restored === undefined) delete cleanEnv["GIT_CONFIG_PARAMETERS"];
    else cleanEnv["GIT_CONFIG_PARAMETERS"] = restored;
  }
  delete cleanEnv["ORCA_BOARD_ORIG_PRE_PUSH_HOOK"];
  delete cleanEnv["ORCA_BOARD_INJECTED_HOOKS_DIR"];
  delete cleanEnv["ORCA_BOARD_PUSH_SKIP_REPO_HOOK"];

  return spawnInherited(origHook, params.hookArgs, params.cwd, cleanEnv, params.stdinBytes);
}

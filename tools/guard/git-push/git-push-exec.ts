import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { sanitizeGitEnv, type GitAliasLookupFn } from "@orca-board/outbound-args";
import type { PrePushUpdate, ScanVirtualFile } from "@orca-board/leak-scan";
import { stripInjectedHooksPathParam, type GitCommandPlan } from "./git-push-args.ts";
import { checkPrivateGitHubPushTarget } from "../private-repo/private-repo.ts";
import { formatRoleRefusal, readPushRole, refuseRoleCommand, refuseRoleUpdates, roleEnv } from "../role-push/role-push.ts";
import { REINSTALL_SHIMS_HINT, stripShimInternalEnv } from "./shim-config.ts";
import {
  OWNER_QUOTE_PASS_ENV,
  checkGitPushOwnerQuotes,
  formatOwnerQuoteGuardFailure,
} from "../owner-quote/owner-quote-guard.ts";
import { isExecutableFile } from "../scan/fs-binary.ts";
import { scanVirtualFilesWithGitleaks } from "../scan/virtual-scan.ts";
import {
  DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
  isIgnorableFsProbeError,
  isZeroSha,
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

const FORWARDED_GUARD_ENV_KEYS = [
  "ORCA_BOARD_SHIM_VERSION",
  "ORCA_BOARD_SHIM_DIGEST",
  "ORCA_BOARD_GIT_SHIM",
  OWNER_QUOTE_PASS_ENV,
  "CLAUDE_CONFIG_DIR",
] as const;

export function buildCheckedPushEnv(params: {
  readonly cleanGitEnv: Readonly<Record<string, string | undefined>>;
  readonly rawEnv: Readonly<Record<string, string | undefined>>;
  readonly nextDepth: string;
  readonly nodeBin: string;
  readonly realGit: string;
  readonly trustedGhPath?: string;
  readonly gitleaksBin: string;
  readonly privateConfigPath: string;
  readonly hooksDirPath: string;
  readonly origHookPath: string;
  readonly skipRepoHook: boolean;
  /** 只在角色推时才有。 */
  readonly pushArgs?: readonly string[] | undefined;
}): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...params.cleanGitEnv };
  for (const key of FORWARDED_GUARD_ENV_KEYS) {
    const val = params.rawEnv[key];
    if (val !== undefined) out[key] = val;
  }
  if (params.trustedGhPath !== undefined) out["ORCA_BOARD_REAL_GH"] = params.trustedGhPath;
  return {
    ...out,
    ...roleEnv(params.rawEnv, params.pushArgs),
    ORCA_BOARD_GIT_DEPTH: params.nextDepth,
    ORCA_BOARD_NODE_BIN: params.nodeBin,
    ORCA_BOARD_REAL_GIT: params.realGit,
    ORCA_BOARD_GITLEAKS_BIN: params.gitleaksBin,
    ORCA_BOARD_PRIVATE_GITLEAKS: params.privateConfigPath,
    ORCA_BOARD_INJECTED_HOOKS_DIR: params.hooksDirPath,
    ORCA_BOARD_ORIG_PRE_PUSH_HOOK: params.origHookPath,
    ORCA_BOARD_PUSH_SKIP_REPO_HOOK: params.skipRepoHook ? "1" : "0",
  };
}

function hasPrivateWordScanFailure(outcome: LinesScanResult): boolean {
  if (outcome.kind === "leaks") {
    return outcome.findings.some((finding) => finding.includes("[本机私人词规则]"));
  }
  if (outcome.kind === "error") {
    return outcome.message.startsWith("本机私人词规则");
  }
  return false;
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
  readonly selfGhScriptPaths?: readonly string[];
  readonly writeNotice?: (text: string) => void;
}): Promise<string | null> {
  const hasNonDeleteUpdate = params.updates.some((update) => !isZeroSha(update.localSha));
  const privateRepoCheck =
    hasNonDeleteUpdate && params.selfGhScriptPaths !== undefined
      ? await checkPrivateGitHubPushTarget({
          remoteUrl: params.remoteUrl,
          guardEnv: params.guardEnv,
          gitEnv: params.gitEnv,
          selfGhScriptPaths: params.selfGhScriptPaths,
        })
      : null;
  if (privateRepoCheck?.isPrivate === true) {
    params.writeNotice?.(
      `[git 防泄露替身] 目标是 GitHub 私有仓库（${privateRepoCheck.repo}），已跳过本机私人词检查；默认密钥规则和交办人原话照查。\n`,
    );
  }
  // 先完成 gitleaks 扫描，再执行同步的原话库检查，避免原话库冷建或等锁阻塞事件循环把 gitleaks 误报成超时。
  const gitleaksOutcome = await scanVirtualFilesWithGitleaks({
    files: params.files,
    env: params.guardEnv,
    gitleaksBin: params.gitleaksBin,
    ...(privateRepoCheck?.isPrivate === true ? {} : { privateConfigPath: params.privateConfigPath }),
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
  const privateRepoFailureNote =
    privateRepoCheck !== null &&
    !privateRepoCheck.isPrivate &&
    hasPrivateWordScanFailure(gitleaksOutcome)
      ? `未确认目标是 GitHub 私有仓库（${privateRepoCheck.reason}），已照旧执行私人词检查。`
      : undefined;
  const failures = [
    formatPrePushScanFailure(gitleaksOutcome)?.trimEnd(),
    privateRepoFailureNote,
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

interface RolePushContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly writeStderr: (text: string) => void;
}

/** 判角色推送时用来问真 git，只读；比历史按提交本来的样子比。 */
function createRoleGitReader(realGit: string, ctx: RolePushContext): Parameters<typeof refuseRoleCommand>[2] {
  const env = { ...sanitizeGitEnv(ctx.env, "guard"), GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" };
  return (gitArgs) => captureStdout(realGit, gitArgs, ctx.cwd, env);
}

/** 角色在推、命令又不许：写明原因，返回 true。人在推一律返回 false，也不起 git。 */
export async function blockRoleCommand(plan: GitCommandPlan, realGit: string, ctx: RolePushContext): Promise<boolean> {
  const role = readPushRole(ctx.env);
  if (role === undefined || plan.kind === "passthrough" || plan.pushArgs === undefined) return false;
  const push = { globalArgs: plan.kind === "push" ? plan.globalArgs : [], pushArgs: plan.pushArgs };
  const refusal = await refuseRoleCommand(push, role, createRoleGitReader(realGit, ctx));
  if (refusal !== null) ctx.writeStderr(formatRoleRefusal(refusal, role));
  return refusal !== null;
}

/** 同上，判的是推送前钩子收到的、git 真要更新的分支。 */
export async function blockRoleUpdates(
  updates: readonly PrePushUpdate[],
  remote: string,
  realGit: string,
  ctx: RolePushContext,
): Promise<boolean> {
  const role = readPushRole(ctx.env);
  if (role === undefined) return false;
  const refusal = await refuseRoleUpdates(updates, remote, role, createRoleGitReader(realGit, ctx));
  if (refusal !== null) ctx.writeStderr(formatRoleRefusal(refusal, role));
  return refusal !== null;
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
  delete cleanEnv["ORCA_BOARD_REAL_GH"];

  return spawnInherited(origHook, params.hookArgs, params.cwd, cleanEnv, params.stdinBytes);
}

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeGitEnv } from "@orca-board/outbound-args";
import { runCliIfMain } from "./quality/check-shared.ts";
import {
  analyzeGitArgs,
  analyzeGitArgsAsync,
  stripInjectedHooksPathParam,
  type GitCommandPlan,
} from "./guard/git-push/git-push-args.ts";
// 静态引进来的东西每条 git 命令都要装载一遍；只有推送用得上的走下面的 loadCheckedPush（#1360）。
import { blockRoleCommand, createGitAliasConfigLookup, spawnInherited } from "./guard/git-push/git-exec-base.ts";
import type { PushContext, ShimSelfPaths } from "./guard/git-push/checked-push.ts";
import {
  GIT_WRAPPER_MARKERS,
  REINSTALL_SHIMS_HINT,
  checkWrapperDepthLimit,
  resolvePinnedRealBinary,
  resolvePinnedTrustedGhPaths,
  type AbsolutePathResult,
} from "./guard/git-push/shim-config.ts";
import { localOnlyPushEnv } from "./guard/git-push/local-only-push.ts";
import { readPushRole, roleEnv } from "./guard/role-push/role-push.ts";
import { findRealBinary } from "./guard/scan/fs-binary.ts";
import { MAX_WRAPPER_DEPTH, formatUnknownError, parsePrePushUpdates, type PrePushUpdate } from "./guard/scan/types.ts";

export {
  analyzeGitArgs,
  parsePrePushUpdates,
  stripInjectedHooksPathParam,
  type GitCommandPlan,
  type PrePushUpdate,
};

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const SELF_SCRIPT_DIR = dirname(SELF_SCRIPT_PATH);
const SHIM_SCRIPT_PATH = join(SELF_SCRIPT_DIR, "git-push-shim.sh");
const SELF_GH_SCRIPT_PATHS: readonly string[] = [
  join(SELF_SCRIPT_DIR, "check-outbound-github.ts"),
  join(SELF_SCRIPT_DIR, "check-outbound-github.mjs"),
];
const HOOKS_DIR_PATH = join(SELF_SCRIPT_DIR, "git-push-hooks");
const HOOK_SCRIPT_PATH = join(HOOKS_DIR_PATH, "pre-push");
const INTERNAL_HOOK_FLAG = "--orca-pre-push-hook";
const SELF_PATHS: ShimSelfPaths = {
  scriptPath: SELF_SCRIPT_PATH,
  ghScriptPaths: SELF_GH_SCRIPT_PATHS,
  hooksDirPath: HOOKS_DIR_PATH,
  hookScriptPath: HOOK_SCRIPT_PATH,
};

export interface RunOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly gitleaksBin?: string;
  readonly writeStderr?: (text: string) => void;
}

export async function findRealGitBinary(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly selfPaths?: readonly string[];
}): Promise<string | null> {
  return findRealBinary({
    binaryName: "git",
    env: params.env,
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    realEnvVar: "ORCA_BOARD_REAL_GIT",
    selfPaths: params.selfPaths ?? [SELF_SCRIPT_PATH, SHIM_SCRIPT_PATH],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
  });
}

function resolvePinnedGit(
  env: Readonly<Record<string, string | undefined>>,
): Promise<AbsolutePathResult> {
  return resolvePinnedRealBinary({
    env,
    envVar: "ORCA_BOARD_REAL_GIT",
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    label: "真 git",
    selfPaths: [SELF_SCRIPT_PATH, SHIM_SCRIPT_PATH],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
  });
}

function resolveEnvContext(options?: RunOptions): PushContext {
  return {
    env: options?.env ?? process.env,
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    cwd: options?.cwd ?? process.cwd(),
    ...(options?.gitleaksBin !== undefined ? { gitleaksBinOverride: options.gitleaksBin } : {}),
    writeStderr: options?.writeStderr ?? ((text: string) => { process.stderr.write(text); }),
  };
}

type LoadedCheckedPush =
  | { readonly ok: true; readonly checked: typeof import("./guard/git-push/checked-push.ts") }
  | { readonly ok: false; readonly reason: string };

/** 装不上就是查不了，查不了就不推：带着原因返回，调用方一律写出原因、按拦下处理。 */
async function loadCheckedPush(): Promise<LoadedCheckedPush> {
  try {
    return { ok: true, checked: await import("./guard/git-push/checked-push.ts") };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `已拦下 git push：查密钥和原话的代码装载失败（${formatUnknownError(err)}），不能查就不推。${REINSTALL_SHIMS_HINT}\n`,
    };
  }
}

const CONVERSATION_DIR_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "AGY_SWAP_HOME",
  "AGY_SWAP_GEMINI_DIR",
] as const;

function conversationDirEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CONVERSATION_DIR_ENV_KEYS) {
    const val = env[key];
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

export async function runGitWrapper(
  args: readonly string[],
  options?: RunOptions,
): Promise<number> {
  const ctx = resolveEnvContext(options);
  const depthCheck = checkWrapperDepthLimit({
    env: ctx.env, envVar: "ORCA_BOARD_GIT_DEPTH", label: "git 防泄露替身", maxDepth: MAX_WRAPPER_DEPTH,
  });
  if (!depthCheck.ok) { ctx.writeStderr(`${depthCheck.reason}\n`); return 1; }
  const realGitRes = await resolvePinnedGit(ctx.env);
  if (!realGitRes.ok) {
    ctx.writeStderr(`${realGitRes.reason}\n`);
    return 127;
  }
  const realGit = realGitRes.path;
  const trustedGhRes = await resolvePinnedTrustedGhPaths(ctx.env, {
    selfPaths: SELF_GH_SCRIPT_PATHS,
  });
  if (!trustedGhRes.ok) {
    ctx.writeStderr(`${trustedGhRes.reason}\n`);
    return 127;
  }
  const plan = await analyzeGitArgsAsync(args, {
    env: ctx.env,
    keepPushArgs: readPushRole(ctx.env) !== undefined,
    lookupConfigAlias: createGitAliasConfigLookup(realGit, ctx.cwd, ctx.env),
    ...(trustedGhRes.paths.length > 0 ? { trustedGhPaths: trustedGhRes.paths } : {}),
  });
  if (await blockRoleCommand(plan, realGit, ctx)) return 1;
  if (plan.kind === "deny") { ctx.writeStderr(`${plan.reason}\n`); return 1; }
  if (plan.kind === "passthrough") {
    return spawnInherited(realGit, plan.runArgs, ctx.cwd, {
      ...sanitizeGitEnv(ctx.env, "guard"),
      ...roleEnv(ctx.env),
      ...localOnlyPushEnv(ctx.env),
      ...conversationDirEnv(ctx.env),
      ORCA_BOARD_GIT_DEPTH: depthCheck.nextDepth,
    });
  }
  const trustedGhPath = trustedGhRes.paths[0];
  const loaded = await loadCheckedPush();
  if (!loaded.ok) { ctx.writeStderr(loaded.reason); return 1; }
  return loaded.checked.runCheckedGitPush({
    self: SELF_PATHS,
    realGit,
    ...(trustedGhPath !== undefined ? { trustedGhPath } : {}),
    plan,
    nextDepth: depthCheck.nextDepth,
    ctx,
  });
}

async function runPrePushHook(hookArgs: readonly string[]): Promise<number> {
  const ctx = resolveEnvContext();
  const loaded = await loadCheckedPush();
  if (!loaded.ok) { ctx.writeStderr(loaded.reason); return 1; }
  return loaded.checked.runPrePushHook({ self: SELF_PATHS, hookArgs, resolvePinnedGit, ctx });
}

async function runCli(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  process.exitCode =
    rawArgs[0] === INTERNAL_HOOK_FLAG
      ? await runPrePushHook(rawArgs.slice(1))
      : await runGitWrapper(rawArgs);
}

runCliIfMain(import.meta.url, "git 防泄露替身", runCli);

import { realpath } from "node:fs/promises";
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
import {
  captureStdout,
  createGitAliasConfigLookup,
  runPrePushLeakAndQuoteChecks,
  spawnInherited,
} from "./guard/git-push/git-push-exec.ts";
import {
  GIT_WRAPPER_MARKERS,
  REINSTALL_SHIMS_HINT,
  checkWrapperDepthLimit,
  formatPathForDisplay,
  requireAbsoluteEnvPath,
  resolvePinnedGitleaksBin,
  resolvePinnedRealBinary,
  resolvePinnedTrustedGhPaths,
  stripShimInternalEnv,
  type AbsolutePathResult,
} from "./guard/git-push/shim-config.ts";
import { verifyRuntimeSnapshotIntegrity } from "./guard/install-shims/shim-integrity.ts";
import { OWNER_QUOTE_PASS_ENV } from "./guard/owner-quote/owner-quote-guard.ts";
import {
  checkPrivateConfigReadable,
  extractPrePushFiles,
  findRealBinary,
  formatUnknownError,
  isExecutableFile,
  isIgnorableFsProbeError,
  MAX_WRAPPER_DEPTH,
  parsePrePushUpdates,
  readStreamToBuffer,
  verifyGitBinary,
  type PrePushUpdate,
} from "./guard-shared.ts";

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
const HOOKS_DIR_PATH = join(SELF_SCRIPT_DIR, "git-push-hooks");
const HOOK_SCRIPT_PATH = join(HOOKS_DIR_PATH, "pre-push");
const INTERNAL_HOOK_FLAG = "--orca-pre-push-hook";

export interface RunOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly gitleaksBin?: string;
  readonly stdinBytes?: Buffer;
  readonly writeStderr?: (text: string) => void;
}

interface EnvContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd: string;
  readonly gitleaksBinOverride?: string;
  readonly writeStderr: (text: string) => void;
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

function resolveEnvContext(options?: RunOptions): EnvContext {
  return {
    env: options?.env ?? process.env,
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    cwd: options?.cwd ?? process.cwd(),
    ...(options?.gitleaksBin !== undefined ? { gitleaksBinOverride: options.gitleaksBin } : {}),
    writeStderr: options?.writeStderr ?? ((text: string) => { process.stderr.write(text); }),
  };
}

async function checkPrerequisites(ctx: EnvContext): Promise<
  | { readonly ok: true; readonly gitleaksBin: string; readonly privateConfigPath: string }
  | { readonly ok: false; readonly reason: string }
> {
  const integrityErr = await verifyRuntimeSnapshotIntegrity({ scriptPath: SELF_SCRIPT_PATH, env: ctx.env });
  if (integrityErr !== null) return { ok: false, reason: `已拦下 git push：${integrityErr}` };

  const gitleaksRes = await resolvePinnedGitleaksBin({
    env: ctx.env,
    ...(ctx.gitleaksBinOverride !== undefined ? { overrideBin: ctx.gitleaksBinOverride } : {}),
  });
  if (!gitleaksRes.ok) return { ok: false, reason: `已拦下 git push：${gitleaksRes.reason}` };

  const privRes = requireAbsoluteEnvPath(ctx.env, "ORCA_BOARD_PRIVATE_GITLEAKS", "本机私人词配置");
  if (!privRes.ok) return { ok: false, reason: `已拦下 git push：缺本机私人词配置（${privRes.reason}）。` };

  const err = await checkPrivateConfigReadable(privRes.path);
  if (err !== null) {
    const shown = formatPathForDisplay(privRes.path, ctx.env, ctx.homeDir);
    return {
      ok: false,
      reason: `已拦下 git push：缺本机私人词配置（${shown}：${err}），无法检查隐私。请按 docs/privacy-words.md 配置后${REINSTALL_SHIMS_HINT}`,
    };
  }
  return { ok: true, gitleaksBin: gitleaksRes.bin, privateConfigPath: privRes.path };
}

async function runCheckedGitPush(params: {
  readonly realGit: string;
  readonly plan: Extract<GitCommandPlan, { readonly kind: "push" }>;
  readonly nextDepth: string;
  readonly ctx: EnvContext;
}): Promise<number> {
  const { realGit, plan, nextDepth, ctx } = params;
  const prereq = await checkPrerequisites(ctx);
  if (!prereq.ok) {
    ctx.writeStderr(`${prereq.reason}\n`);
    return 1;
  }
  const cleanGitEnv = sanitizeGitEnv(ctx.env, "guard");
  const gitErr = await verifyGitBinary(realGit, ctx.cwd, cleanGitEnv);
  if (gitErr !== null) {
    ctx.writeStderr(`已拦下 git push：${gitErr}，不能查就不推。\n`);
    return 1;
  }
  const hookLookup = await captureStdout(
    realGit,
    [...plan.globalArgs, "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"],
    ctx.cwd,
    cleanGitEnv,
  );
  const origHookPath = hookLookup.exitCode === 0 ? hookLookup.stdout.trim() : "";

  const shimVersion = ctx.env["ORCA_BOARD_SHIM_VERSION"];
  const shimDigest = ctx.env["ORCA_BOARD_SHIM_DIGEST"];
  const gitShimPath = ctx.env["ORCA_BOARD_GIT_SHIM"];
  const ownerQuotePass = ctx.env[OWNER_QUOTE_PASS_ENV];
  const claudeConfigDir = ctx.env["CLAUDE_CONFIG_DIR"];
  return spawnInherited(
    realGit,
    [...plan.globalArgs, "-c", `core.hooksPath=${HOOKS_DIR_PATH}`, "push", ...plan.sanitizedPushArgs],
    ctx.cwd,
    {
      ...cleanGitEnv,
      ...(shimVersion !== undefined ? { ORCA_BOARD_SHIM_VERSION: shimVersion } : {}),
      ...(shimDigest !== undefined ? { ORCA_BOARD_SHIM_DIGEST: shimDigest } : {}),
      ...(gitShimPath !== undefined ? { ORCA_BOARD_GIT_SHIM: gitShimPath } : {}),
      ...(ownerQuotePass !== undefined ? { [OWNER_QUOTE_PASS_ENV]: ownerQuotePass } : {}),
      ...(claudeConfigDir !== undefined ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
      ORCA_BOARD_GIT_DEPTH: nextDepth,
      ORCA_BOARD_NODE_BIN: process.execPath,
      ORCA_BOARD_REAL_GIT: realGit,
      ORCA_BOARD_GITLEAKS_BIN: prereq.gitleaksBin,
      ORCA_BOARD_PRIVATE_GITLEAKS: prereq.privateConfigPath,
      ORCA_BOARD_INJECTED_HOOKS_DIR: HOOKS_DIR_PATH,
      ORCA_BOARD_ORIG_PRE_PUSH_HOOK: origHookPath,
      ORCA_BOARD_PUSH_SKIP_REPO_HOOK: plan.skipRepoHook ? "1" : "0",
    },
  );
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
  if (!realGitRes.ok) { ctx.writeStderr(`${realGitRes.reason}\n`); return 127; }
  const realGit = realGitRes.path;
  const ghSelf = join(SELF_SCRIPT_DIR, SELF_SCRIPT_PATH.endsWith(".mjs") ? "check-outbound-github.mjs" : "check-outbound-github.ts");
  const trustedGhRes = await resolvePinnedTrustedGhPaths(ctx.env, { selfPaths: [ghSelf] });
  if (!trustedGhRes.ok) { ctx.writeStderr(`${trustedGhRes.reason}\n`); return 127; }
  const plan = await analyzeGitArgsAsync(args, {
    env: ctx.env,
    lookupConfigAlias: createGitAliasConfigLookup(realGit, ctx.cwd, ctx.env),
    ...(trustedGhRes.paths.length > 0 ? { trustedGhPaths: trustedGhRes.paths } : {}),
  });
  if (plan.kind === "deny") { ctx.writeStderr(`${plan.reason}\n`); return 1; }
  if (plan.kind === "passthrough") {
    return spawnInherited(realGit, args, ctx.cwd, {
      ...sanitizeGitEnv(ctx.env, "guard"),
      ORCA_BOARD_GIT_DEPTH: depthCheck.nextDepth,
    });
  }
  return runCheckedGitPush({ realGit, plan, nextDepth: depthCheck.nextDepth, ctx });
}

async function chainRepoPrePushHook(
  hookArgs: readonly string[],
  stdinBytes: Buffer,
  ctx: EnvContext,
): Promise<number> {
  if (ctx.env["ORCA_BOARD_PUSH_SKIP_REPO_HOOK"] === "1") return 0;

  const origHook = ctx.env["ORCA_BOARD_ORIG_PRE_PUSH_HOOK"]?.trim();
  if (origHook === undefined || origHook.length === 0) return 0;
  if (!(await isExecutableFile(origHook))) return 0;

  try {
    if ((await realpath(origHook)) === (await realpath(HOOK_SCRIPT_PATH))) return 0;
  } catch (err: unknown) {
    if (isIgnorableFsProbeError(err)) return 0;
    throw err;
  }

  const cleanEnv = stripShimInternalEnv(ctx.env);
  const injectedDir = ctx.env["ORCA_BOARD_INJECTED_HOOKS_DIR"];
  if (injectedDir !== undefined && injectedDir.length > 0) {
    const restored = stripInjectedHooksPathParam(cleanEnv["GIT_CONFIG_PARAMETERS"], injectedDir);
    if (restored === undefined) delete cleanEnv["GIT_CONFIG_PARAMETERS"];
    else cleanEnv["GIT_CONFIG_PARAMETERS"] = restored;
  }
  delete cleanEnv["ORCA_BOARD_ORIG_PRE_PUSH_HOOK"];
  delete cleanEnv["ORCA_BOARD_INJECTED_HOOKS_DIR"];
  delete cleanEnv["ORCA_BOARD_PUSH_SKIP_REPO_HOOK"];

  return spawnInherited(origHook, hookArgs, ctx.cwd, cleanEnv, stdinBytes);
}

async function runPrePushHook(
  hookArgs: readonly string[],
  options?: RunOptions,
): Promise<number> {
  const ctx = resolveEnvContext(options);
  const prereq = await checkPrerequisites(ctx);
  if (!prereq.ok) {
    ctx.writeStderr(`${prereq.reason}\n`);
    return 1;
  }
  const realGitRes = await resolvePinnedGit(ctx.env);
  if (!realGitRes.ok) {
    ctx.writeStderr(`已拦下 git push：${realGitRes.reason}\n`);
    return 1;
  }

  const stdinBytes = options?.stdinBytes ?? (await readStreamToBuffer(process.stdin));
  let updates: readonly PrePushUpdate[];
  try {
    updates = parsePrePushUpdates(stdinBytes.toString("utf8"));
  } catch (err: unknown) {
    ctx.writeStderr(`已拦下 git push：${formatUnknownError(err)}，不能查就不推。\n`);
    return 1;
  }

  const cleanGitEnv = sanitizeGitEnv(ctx.env, "guard");
  const extracted = await extractPrePushFiles({
    updates,
    gitBin: realGitRes.path,
    cwd: ctx.cwd,
    env: cleanGitEnv,
    ...(hookArgs[0] !== undefined ? { remoteName: hookArgs[0] } : {}),
    ...(hookArgs[1] !== undefined ? { remoteUrl: hookArgs[1] } : {}),
  });
  if (!extracted.ok) {
    ctx.writeStderr(`已拦下 git push：${extracted.message}，不能查就不推。\n`);
    return 1;
  }

  const failureText = await runPrePushLeakAndQuoteChecks({
    files: extracted.files,
    updates,
    remoteName: hookArgs[0] ?? "",
    remoteUrl: hookArgs[1] ?? "",
    realGitPath: realGitRes.path,
    cwd: ctx.cwd,
    gitEnv: cleanGitEnv,
    guardEnv: ctx.env,
    ...(ctx.homeDir !== undefined ? { homeDir: ctx.homeDir } : {}),
    gitleaksBin: prereq.gitleaksBin,
    privateConfigPath: prereq.privateConfigPath,
  });
  if (failureText !== null) {
    ctx.writeStderr(failureText);
    return 1;
  }
  return chainRepoPrePushHook(hookArgs, stdinBytes, ctx);
}

async function runCli(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  process.exitCode =
    rawArgs[0] === INTERNAL_HOOK_FLAG
      ? await runPrePushHook(rawArgs.slice(1))
      : await runGitWrapper(rawArgs);
}

runCliIfMain(import.meta.url, "git 防泄露替身", runCli);

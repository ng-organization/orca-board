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
  blockRoleCommand,
  blockRoleUpdates,
  buildCheckedPushEnv,
  captureStdout,
  chainRepoPrePushHook,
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
  type AbsolutePathResult,
} from "./guard/git-push/shim-config.ts";
import { verifyRuntimeSnapshotIntegrity } from "./guard/install-shims/shim-integrity.ts";
import { readPushRole, roleEnv } from "./guard/role-push/role-push.ts";
import {
  checkPrivateConfigReadable,
  extractPrePushFiles,
  findRealBinary,
  formatFullHistoryNotice,
  formatUnknownError,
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
const SELF_GH_SCRIPT_PATHS: readonly string[] = [
  join(SELF_SCRIPT_DIR, "check-outbound-github.ts"),
  join(SELF_SCRIPT_DIR, "check-outbound-github.mjs"),
];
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
  readonly trustedGhPath?: string;
  readonly plan: Extract<GitCommandPlan, { readonly kind: "push" }>;
  readonly nextDepth: string;
  readonly ctx: EnvContext;
}): Promise<number> {
  const { realGit, trustedGhPath, plan, nextDepth, ctx } = params;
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

  return spawnInherited(
    realGit,
    [...plan.globalArgs, "-c", `core.hooksPath=${HOOKS_DIR_PATH}`, "push", ...plan.sanitizedPushArgs],
    ctx.cwd,
    buildCheckedPushEnv({
      cleanGitEnv,
      rawEnv: ctx.env,
      nextDepth,
      nodeBin: process.execPath,
      realGit,
      ...(trustedGhPath !== undefined ? { trustedGhPath } : {}),
      gitleaksBin: prereq.gitleaksBin,
      privateConfigPath: prereq.privateConfigPath,
      hooksDirPath: HOOKS_DIR_PATH,
      origHookPath,
      skipRepoHook: plan.skipRepoHook,
      pushArgs: plan.pushArgs,
    }),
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
    return spawnInherited(realGit, args, ctx.cwd, {
      ...sanitizeGitEnv(ctx.env, "guard"),
      ...roleEnv(ctx.env),
      ORCA_BOARD_GIT_DEPTH: depthCheck.nextDepth,
    });
  }
  const trustedGhPath = trustedGhRes.paths[0];
  return runCheckedGitPush({
    realGit,
    ...(trustedGhPath !== undefined ? { trustedGhPath } : {}),
    plan,
    nextDepth: depthCheck.nextDepth,
    ctx,
  });
}

function tryParsePrePushUpdates(
  stdinBytes: Buffer,
):
  | { readonly ok: true; readonly updates: readonly PrePushUpdate[] }
  | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, updates: parsePrePushUpdates(stdinBytes.toString("utf8")) };
  } catch (err: unknown) {
    return { ok: false, reason: `已拦下 git push：${formatUnknownError(err)}，不能查就不推。\n` };
  }
}

async function runPrePushHook(
  hookArgs: readonly string[],
  options?: RunOptions,
): Promise<number> {
  const ctx = resolveEnvContext(options);
  const prereq = await checkPrerequisites(ctx);
  if (!prereq.ok) { ctx.writeStderr(`${prereq.reason}\n`); return 1; }
  const realGitRes = await resolvePinnedGit(ctx.env);
  if (!realGitRes.ok) { ctx.writeStderr(`已拦下 git push：${realGitRes.reason}\n`); return 1; }

  const stdinBytes = options?.stdinBytes ?? (await readStreamToBuffer(process.stdin));
  const parsed = tryParsePrePushUpdates(stdinBytes);
  if (!parsed.ok) { ctx.writeStderr(parsed.reason); return 1; }
  const { updates } = parsed;

  if (await blockRoleUpdates(updates, hookArgs[0] ?? "", realGitRes.path, ctx)) return 1;

  const cleanGitEnv = sanitizeGitEnv(ctx.env, "guard");
  const extracted = await extractPrePushFiles({
    updates,
    gitBin: realGitRes.path,
    cwd: ctx.cwd,
    env: cleanGitEnv,
    onFullHistory: (reason, cause) => { ctx.writeStderr(formatFullHistoryNotice(reason, cause)); },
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
    selfGhScriptPaths: SELF_GH_SCRIPT_PATHS,
    writeNotice: ctx.writeStderr,
  });
  if (failureText !== null) {
    ctx.writeStderr(failureText);
    return 1;
  }
  return chainRepoPrePushHook({
    hookArgs,
    stdinBytes,
    hookScriptPath: HOOK_SCRIPT_PATH,
    env: ctx.env,
    cwd: ctx.cwd,
  });
}

async function runCli(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  process.exitCode =
    rawArgs[0] === INTERNAL_HOOK_FLAG
      ? await runPrePushHook(rawArgs.slice(1))
      : await runGitWrapper(rawArgs);
}

runCliIfMain(import.meta.url, "git 防泄露替身", runCli);

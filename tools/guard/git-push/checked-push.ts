// 只有推送用得上的那一大块：前提检查、扫密钥和私人词、查交办人原话、私有仓库判断。
// 入口只在要推送时动态装载它（#1360）。装载失败由入口拦下，这里不需要也不能有别的退路。
import { sanitizeGitEnv } from "@orca-board/outbound-args";
import { readStreamToBuffer, parsePrePushUpdates, formatUnknownError, type PrePushUpdate } from "../scan/types.ts";
import { checkPrivateConfigReadable, verifyGitBinary } from "../scan/fs-binary.ts";
import { extractPrePushFiles, formatFullHistoryNotice } from "../scan/virtual-scan.ts";
import { verifyRuntimeSnapshotIntegrity } from "../install-shims/shim-integrity.ts";
import { blockRoleUpdates, captureStdout, spawnInherited } from "./git-exec-base.ts";
import type { GitCommandPlan } from "./git-push-args.ts";
import { buildCheckedPushEnv, chainRepoPrePushHook, runPrePushLeakAndQuoteChecks } from "./git-push-exec.ts";
import { blockLocalOnlyHookUrl } from "./local-only-push.ts";
import {
  REINSTALL_SHIMS_HINT,
  formatPathForDisplay,
  requireAbsoluteEnvPath,
  resolvePinnedGitleaksBin,
  type AbsolutePathResult,
} from "./shim-config.ts";

/** 快照里各文件的位置由入口按自己所在处算好传进来；这里的代码打包后在分块目录里，不能自己推。 */
export interface ShimSelfPaths {
  readonly scriptPath: string;
  readonly ghScriptPaths: readonly string[];
  readonly hooksDirPath: string;
  readonly hookScriptPath: string;
}

export interface PushContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd: string;
  readonly gitleaksBinOverride?: string;
  readonly writeStderr: (text: string) => void;
}

async function checkPrerequisites(ctx: PushContext, scriptPath: string): Promise<
  | { readonly ok: true; readonly gitleaksBin: string; readonly privateConfigPath: string }
  | { readonly ok: false; readonly reason: string }
> {
  const integrityErr = await verifyRuntimeSnapshotIntegrity({ scriptPath, env: ctx.env });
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

export async function runCheckedGitPush(params: {
  readonly self: ShimSelfPaths;
  readonly realGit: string;
  readonly trustedGhPath?: string;
  readonly plan: Extract<GitCommandPlan, { readonly kind: "push" }>;
  readonly nextDepth: string;
  readonly ctx: PushContext;
}): Promise<number> {
  const { self, realGit, trustedGhPath, plan, nextDepth, ctx } = params;
  const prereq = await checkPrerequisites(ctx, self.scriptPath);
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
    [...plan.globalArgs, "-c", `core.hooksPath=${self.hooksDirPath}`, "push", ...plan.sanitizedPushArgs],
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
      hooksDirPath: self.hooksDirPath,
      origHookPath,
      skipRepoHook: plan.skipRepoHook,
      pushArgs: plan.pushArgs,
    }),
  );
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

export async function runPrePushHook(params: {
  readonly self: ShimSelfPaths;
  readonly hookArgs: readonly string[];
  readonly resolvePinnedGit: (env: PushContext["env"]) => Promise<AbsolutePathResult>;
  readonly ctx: PushContext;
}): Promise<number> {
  const { self, hookArgs, ctx } = params;
  const prereq = await checkPrerequisites(ctx, self.scriptPath);
  if (!prereq.ok) { ctx.writeStderr(`${prereq.reason}\n`); return 1; }
  const realGitRes = await params.resolvePinnedGit(ctx.env);
  if (!realGitRes.ok) { ctx.writeStderr(`已拦下 git push：${realGitRes.reason}\n`); return 1; }

  const stdinBytes = await readStreamToBuffer(process.stdin);
  const parsed = tryParsePrePushUpdates(stdinBytes);
  if (!parsed.ok) { ctx.writeStderr(parsed.reason); return 1; }
  const { updates } = parsed;

  if (blockLocalOnlyHookUrl(hookArgs[1], ctx)) return 1;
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
    selfGhScriptPaths: self.ghScriptPaths,
    writeNotice: ctx.writeStderr,
  });
  if (failureText !== null) {
    ctx.writeStderr(failureText);
    return 1;
  }
  return chainRepoPrePushHook({
    hookArgs,
    stdinBytes,
    hookScriptPath: self.hookScriptPath,
    env: ctx.env,
    cwd: ctx.cwd,
  });
}

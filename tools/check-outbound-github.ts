import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCliIfMain } from "./quality/check-shared.ts";
import { analyzeGhArgs, type OutboundCommandPlan } from "./guard/outbound-github/gh-args.ts";
import { checkCwdGitRemoteAgainstBoundRepo } from "./guard/outbound-github/gh-cwd-remote.ts";
import {
  readLocalGitFillMessages,
  runOutboundLeakAndQuoteChecks,
  spawnRealGhProcess,
  type OutboundTextPart,
  type RealGhResult,
} from "./guard/outbound-github/gh-exec.ts";
import {
  GH_WRAPPER_MARKERS,
  REINSTALL_SHIMS_HINT,
  checkWrapperDepthLimit,
  formatPathForDisplay,
  requireAbsoluteEnvPath,
  resolvePinnedGitleaksBin,
  resolvePinnedRealBinary,
  type AbsolutePathResult,
} from "./guard/git-push/shim-config.ts";
import { verifyRuntimeSnapshotIntegrity } from "./guard/install-shims/shim-integrity.ts";
import type { OwnerQuoteGuardOutcome } from "./guard/owner-quote/owner-quote-guard.ts";
import {
  checkPrivateConfigReadable,
  findRealBinary,
  formatUnknownError,
  MAX_WRAPPER_DEPTH,
  readStreamToBuffer,
  resolvePrivateConfigPath,
  runGitleaksStdin,
  type GitleaksScanOutcome,
} from "./guard-shared.ts";

export { analyzeGhArgs, resolvePrivateConfigPath, type OutboundCommandPlan };

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);

export type GuardResult =
  | { readonly action: "allow"; readonly stdinBytes: Buffer | null }
  | { readonly action: "deny"; readonly reason: string };

export interface GuardDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd: string;
  readonly boundRepo?: string;
  readonly stdinIsTTY: boolean;
  readonly readStdinBytes: () => Promise<Buffer>;
  readonly readFileBytes: (filePath: string) => Promise<Buffer>;
  readonly readGitFillMessages?: (baseBranch?: string) => Promise<string>;
  readonly checkPrivateConfigReadable: (filePath: string) => Promise<string | null>;
  readonly runGitleaksStdin: (params: {
    readonly input: Buffer;
    readonly mode: "default" | "private";
    readonly configPath?: string;
  }) => Promise<GitleaksScanOutcome>;
  readonly checkOwnerQuotes?: (params: {
    readonly args: readonly string[];
    readonly parts: readonly OutboundTextPart[];
    readonly boundRepo?: string;
    readonly targetRepo?: string;
    readonly localGitTarget?: string;
  }) => OwnerQuoteGuardOutcome | Promise<OwnerQuoteGuardOutcome>;
  readonly checkCwdRemote?: (params: {
    readonly boundRepo: string;
    readonly summary: string;
  }) => Promise<string | null>;
  readonly findRealGh: () => Promise<string | null>;
  readonly resolveRealGh?: () => Promise<AbsolutePathResult>;
  readonly execRealGh: (params: {
    readonly binary: string;
    readonly args: readonly string[];
    readonly stdinBytes: Buffer | null;
  }) => Promise<RealGhResult>;
}

export async function findRealGhBinary(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly selfScriptPath?: string;
}): Promise<string | null> {
  return findRealBinary({
    binaryName: "gh",
    env: params.env,
    shimEnvVar: "ORCA_BOARD_GH_SHIM",
    realEnvVar: "ORCA_BOARD_REAL_GH",
    selfPaths: [params.selfScriptPath ?? SELF_SCRIPT_PATH],
    wrapperMarkers: GH_WRAPPER_MARKERS,
  });
}

async function collectOutboundParts(
  plan: OutboundCommandPlan,
  deps: GuardDeps,
): Promise<
  | { readonly ok: true; readonly parts: readonly OutboundTextPart[]; readonly stdinBytes: Buffer | null }
  | { readonly ok: false; readonly reason: string }
> {
  const parts: OutboundTextPart[] = plan.inlineTexts.map((item) => ({ label: item.label, text: item.text }));

  for (const ref of plan.fileRefs) {
    const resolvedPath = isAbsolute(ref.pathText) ? ref.pathText : resolve(deps.cwd, ref.pathText);
    const displayPath = formatPathForDisplay(ref.pathText, deps.env, deps.homeDir);
    try {
      const bytes = await deps.readFileBytes(resolvedPath);
      parts.push({ label: `引用文件 ${displayPath}`, text: bytes.toString("utf8") });
    } catch (err: unknown) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：无法读取引用文件 ${displayPath}（${formatUnknownError(err)}），不能查就不发。`,
      };
    }
  }

  let stdinBytes: Buffer | null = null;
  if (plan.readsStdin) {
    try {
      stdinBytes = await deps.readStdinBytes();
    } catch (err: unknown) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：无法读取标准输入（${formatUnknownError(err)}），不能查就不发。`,
      };
    }
    parts.push({ label: "标准输入 (-)", text: stdinBytes.toString("utf8") });
  }

  if (plan.fillsFromGit === true) {
    if (deps.readGitFillMessages === undefined) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：使用了 --fill 但无法读取本地分支提交说明，不能查就不发。`,
      };
    }
    try {
      const fillText = await deps.readGitFillMessages(plan.baseBranch);
      if (fillText.length > 0) parts.push({ label: "--fill 提交说明", text: fillText });
    } catch (err: unknown) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：无法读取 --fill 对应的提交说明（${formatUnknownError(err)}），不能查就不发。`,
      };
    }
  }
  return { ok: true, parts, stdinBytes };
}

async function verifyBoundCwdRemote(
  plan: OutboundCommandPlan,
  boundRepo: string | undefined,
  deps: GuardDeps,
): Promise<string | null> {
  if (boundRepo === undefined || boundRepo.length === 0 || plan.usesCwdRepo !== true) return null;
  return deps.checkCwdRemote !== undefined
    ? deps.checkCwdRemote({ boundRepo, summary: plan.summary })
    : checkCwdGitRemoteAgainstBoundRepo({ cwd: deps.cwd, env: deps.env, boundRepo, summary: plan.summary });
}

export async function checkGhInvocation(
  args: readonly string[],
  deps: GuardDeps,
): Promise<GuardResult> {
  const boundRepo = deps.boundRepo ?? deps.env["ORCA_BOARD_BOUND_REPO"]?.trim();
  const plan = analyzeGhArgs(args, deps.stdinIsTTY, {
    env: deps.env,
    ...(boundRepo !== undefined && boundRepo.length > 0 ? { boundRepo } : {}),
  });
  if (plan.denied !== undefined) return { action: "deny", reason: plan.denied.reason };
  const cwdDeny = await verifyBoundCwdRemote(plan, boundRepo, deps);
  if (cwdDeny !== null) return { action: "deny", reason: cwdDeny };
  if (!plan.isOutbound) return { action: "allow", stdinBytes: null };

  const privRes = requireAbsoluteEnvPath(deps.env, "ORCA_BOARD_PRIVATE_GITLEAKS", "本机私人词配置");
  if (!privRes.ok) return { action: "deny", reason: `已拦下 ${plan.summary}：缺本机私人词配置（${privRes.reason}）。` };
  const privateConfigErr = await deps.checkPrivateConfigReadable(privRes.path);
  if (privateConfigErr !== null) {
    const shown = formatPathForDisplay(privRes.path, deps.env, deps.homeDir);
    return {
      action: "deny",
      reason: `已拦下 ${plan.summary}：缺本机私人词配置（${shown}：${privateConfigErr}），无法检查隐私。请按 docs/privacy-words.md 配置后${REINSTALL_SHIMS_HINT}`,
    };
  }
  const collected = await collectOutboundParts(plan, deps);
  if (!collected.ok) return { action: "deny", reason: collected.reason };
  const resolvedTargetRepo = plan.targetRepo?.canonical ?? plan.targetRepoRaw;
  const denyReason = await runOutboundLeakAndQuoteChecks({
    summary: plan.summary, args, parts: collected.parts, cwd: deps.cwd, env: deps.env, privateConfigPath: privRes.path,
    ...(boundRepo !== undefined && boundRepo.length > 0 ? { boundRepo } : {}),
    ...(resolvedTargetRepo !== undefined && resolvedTargetRepo.length > 0 ? { targetRepo: resolvedTargetRepo } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    runGitleaksStdin: deps.runGitleaksStdin,
    ...(deps.checkOwnerQuotes !== undefined ? { checkOwnerQuotes: deps.checkOwnerQuotes } : {}),
  });
  return denyReason !== null ? { action: "deny", reason: denyReason } : { action: "allow", stdinBytes: collected.stdinBytes };
}

export async function runGhWrapper(
  args: readonly string[],
  deps: GuardDeps,
  writeStderr: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): Promise<number> {
  const depthCheck = checkWrapperDepthLimit({ env: deps.env, envVar: "ORCA_BOARD_GH_DEPTH", label: "防泄露替身", maxDepth: MAX_WRAPPER_DEPTH });
  if (!depthCheck.ok) { writeStderr(`${depthCheck.reason}\n`); return 1; }
  const integrityErr = await verifyRuntimeSnapshotIntegrity({ scriptPath: SELF_SCRIPT_PATH, env: deps.env });
  if (integrityErr !== null) { writeStderr(`${integrityErr}\n`); return 1; }
  const decision = await checkGhInvocation(args, deps);
  if (decision.action === "deny") { writeStderr(`${decision.reason}\n`); return 1; }
  let realGh: string;
  if (deps.resolveRealGh !== undefined) {
    const resolved = await deps.resolveRealGh();
    if (!resolved.ok) { writeStderr(`${resolved.reason}\n`); return 127; }
    realGh = resolved.path;
  } else {
    const found = await deps.findRealGh();
    if (found === null) { writeStderr(`缺少有效的真 gh 绝对路径（ORCA_BOARD_REAL_GH）。${REINSTALL_SHIMS_HINT}\n`); return 127; }
    realGh = found;
  }
  const result = await deps.execRealGh({ binary: realGh, args, stdinBytes: decision.stdinBytes });
  return result.signal !== null ? 128 : result.exitCode;
}

export function createDefaultDeps(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly stdinIsTTY?: boolean;
  readonly gitleaksBin?: string;
}): GuardDeps {
  const env = options?.env ?? process.env;
  const resolvedCwd = options?.cwd ?? process.cwd();
  const stdinIsTTY = options?.stdinIsTTY ?? process.stdin.isTTY;
  const gitleaksBinOverride = options?.gitleaksBin;

  const resolvePinnedGh = (): Promise<AbsolutePathResult> =>
    resolvePinnedRealBinary({
      env,
      envVar: "ORCA_BOARD_REAL_GH",
      shimEnvVar: "ORCA_BOARD_GH_SHIM",
      label: "真 gh",
      selfPaths: [SELF_SCRIPT_PATH],
      wrapperMarkers: GH_WRAPPER_MARKERS,
    });

  return {
    env,
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    cwd: resolvedCwd,
    stdinIsTTY,
    readStdinBytes: () => readStreamToBuffer(process.stdin),
    readFileBytes: (filePath) => readFile(filePath),
    readGitFillMessages: (baseBranch) =>
      readLocalGitFillMessages({ cwd: resolvedCwd, env, ...(baseBranch !== undefined ? { baseBranch } : {}) }),
    checkPrivateConfigReadable,
    checkCwdRemote: ({ boundRepo, summary }) =>
      checkCwdGitRemoteAgainstBoundRepo({ cwd: resolvedCwd, env, boundRepo, summary }),
    runGitleaksStdin: async (params) => {
      const resolved = await resolvePinnedGitleaksBin({
        env,
        ...(gitleaksBinOverride !== undefined ? { overrideBin: gitleaksBinOverride } : {}),
      });
      if (!resolved.ok) {
        return resolved.kind === "missing_binary"
          ? { kind: "missing_binary" }
          : { kind: "error", message: resolved.reason };
      }
      return runGitleaksStdin({
        input: params.input,
        mode: params.mode,
        env,
        gitleaksBin: resolved.bin,
        ...(params.configPath !== undefined ? { configPath: params.configPath } : {}),
      });
    },
    resolveRealGh: resolvePinnedGh,
    findRealGh: async () => {
      const res = await resolvePinnedGh();
      return res.ok ? res.path : null;
    },
    execRealGh: ({ binary, args, stdinBytes }) =>
      spawnRealGhProcess({ binary, args, stdinBytes, cwd: resolvedCwd, env }),
  };
}

async function runCli(): Promise<void> {
  process.exitCode = await runGhWrapper(process.argv.slice(2), createDefaultDeps());
}

runCliIfMain(import.meta.url, "gh 防泄露替身", runCli);

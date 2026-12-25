import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isExecutableFile, verifyExplicitRealBinary } from "../scan/fs-binary.ts";
import { checkBinaryPathTrust, type PathTrustPolicy } from "../scan/path-trust.ts";
import { isIgnorableFsProbeError, redactHomePrefix } from "../scan/types.ts";
import { OWNER_QUOTE_PASS_ENV } from "../owner-quote/owner-quote-pass.ts";
import { LOCAL_ONLY_PUSH_ENV } from "./local-only-push.ts";

export const REINSTALL_SHIMS_HINT =
  "请运行 node tools/install-shims.ts 重新安装防泄露替身（见 docs/push-guard.md 与 docs/outbound-guard.md）。";

export const GIT_WRAPPER_MARKERS: readonly string[] = [
  "check-git-push.ts",
  "check-git-push.mjs",
  "git-push-shim.sh",
];

export const GH_WRAPPER_MARKERS: readonly string[] = [
  "check-outbound-github.ts",
  "check-outbound-github.mjs",
];

export type AbsolutePathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

export function requireAbsoluteEnvPath(
  env: Readonly<Record<string, string | undefined>>,
  envVar: string,
  label: string,
): AbsolutePathResult {
  const raw = env[envVar]?.trim();
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      reason: `缺少 ${label} 绝对路径（未设置 ${envVar}，替身不从 HOME 或 PATH 推导）。${REINSTALL_SHIMS_HINT}`,
    };
  }
  if (!isAbsolute(raw)) {
    return {
      ok: false,
      reason: `${label} 必须是绝对路径（当前 ${envVar}=${raw}）。${REINSTALL_SHIMS_HINT}`,
    };
  }
  return { ok: true, path: raw };
}

export async function resolvePinnedGitleaksBin(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly overrideBin?: string;
}): Promise<
  | { readonly ok: true; readonly bin: string }
  | { readonly ok: false; readonly kind: "missing_config" | "missing_binary"; readonly reason: string }
> {
  if (params.overrideBin !== undefined) {
    if (!isAbsolute(params.overrideBin)) {
      return {
        ok: false,
        kind: "missing_config",
        reason: `gitleaks 路径必须是绝对路径（当前 ${params.overrideBin}）。${REINSTALL_SHIMS_HINT}`,
      };
    }
    if (!(await isExecutableFile(params.overrideBin))) {
      return {
        ok: false,
        kind: "missing_binary",
        reason: `未找到 gitleaks（${params.overrideBin} 不可执行），无法检查密钥和隐私。请先运行 tools/install-gitleaks.sh，再${REINSTALL_SHIMS_HINT}`,
      };
    }
    return { ok: true, bin: params.overrideBin };
  }

  const parsed = requireAbsoluteEnvPath(params.env, "ORCA_BOARD_GITLEAKS_BIN", "gitleaks");
  if (!parsed.ok) {
    return { ok: false, kind: "missing_config", reason: parsed.reason };
  }
  if (!(await isExecutableFile(parsed.path))) {
    return {
      ok: false,
      kind: "missing_binary",
      reason: `未找到 gitleaks（ORCA_BOARD_GITLEAKS_BIN=${parsed.path} 不可执行），无法检查密钥和隐私。请先运行 tools/install-gitleaks.sh，再${REINSTALL_SHIMS_HINT}`,
    };
  }
  return { ok: true, bin: parsed.path };
}

export async function resolvePinnedRealBinary(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly envVar: string;
  readonly shimEnvVar: string;
  readonly label: string;
  readonly selfPaths: readonly string[];
  readonly wrapperMarkers: readonly string[];
  readonly trustPolicy?: PathTrustPolicy;
}): Promise<AbsolutePathResult> {
  const parsed = requireAbsoluteEnvPath(params.env, params.envVar, params.label);
  if (!parsed.ok) {
    return parsed;
  }
  const usable = await verifyExplicitRealBinary({
    candidatePath: parsed.path,
    env: params.env,
    shimEnvVar: params.shimEnvVar,
    selfPaths: params.selfPaths,
    wrapperMarkers: params.wrapperMarkers,
  });
  if (!usable) {
    return {
      ok: false,
      reason: `${params.label} 无效、不可执行或指向替身自身（${params.envVar}=${parsed.path}）。${REINSTALL_SHIMS_HINT}`,
    };
  }
  const trustErr = await checkBinaryPathTrust(parsed.path, {
    checkAncestors: false,
    ...(params.trustPolicy !== undefined ? { policy: params.trustPolicy } : {}),
  });
  if (trustErr !== null) {
    return {
      ok: false,
      reason: `${params.label} 权限不可信（${params.envVar}=${parsed.path}）：${trustErr}。${REINSTALL_SHIMS_HINT}`,
    };
  }
  return { ok: true, path: parsed.path };
}

export function formatPathForDisplay(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
  homeDirOverride?: string,
): string {
  const home = homeDirOverride ?? env["HOME"] ?? "";
  return home.length > 0 ? redactHomePrefix(filePath, home) : filePath;
}

export type WrapperDepthResult =
  | { readonly ok: true; readonly depth: number }
  | { readonly ok: false };

export function parseWrapperDepth(raw: string | undefined): WrapperDepthResult {
  if (raw === undefined) return { ok: true, depth: 0 };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, depth: 0 };
  if (!/^\d+$/u.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return { ok: false };
  return { ok: true, depth: parsed };
}

export function checkWrapperDepthLimit(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly envVar: string;
  readonly label: string;
  readonly maxDepth: number;
}): { readonly ok: true; readonly nextDepth: string } | { readonly ok: false; readonly reason: string } {
  const depthRes = parseWrapperDepth(params.env[params.envVar]);
  if (!depthRes.ok) {
    return {
      ok: false,
      reason: `${params.label}检测到非法的递归深度（${params.envVar}），已中止。${REINSTALL_SHIMS_HINT}`,
    };
  }
  if (depthRes.depth >= params.maxDepth) {
    return {
      ok: false,
      reason: `${params.label}检测到递归调用，已中止。${REINSTALL_SHIMS_HINT}`,
    };
  }
  return { ok: true, nextDepth: String(depthRes.depth + 1) };
}

export function stripShimInternalEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = { ...env };
  delete cleaned["ORCA_BOARD_SHIM_DIGEST"];
  delete cleaned["ORCA_BOARD_SHIM_VERSION"];
  Reflect.deleteProperty(cleaned, OWNER_QUOTE_PASS_ENV);
  Reflect.deleteProperty(cleaned, LOCAL_ONLY_PUSH_ENV);
  return cleaned;
}

export type TrustedGhPathsResult =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly reason: string };

export async function resolvePinnedTrustedGhPaths(
  env: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly selfPaths?: readonly string[];
    readonly trustPolicy?: PathTrustPolicy;
  },
): Promise<TrustedGhPathsResult> {
  const pinned = env["ORCA_BOARD_REAL_GH"]?.trim();
  if (pinned === undefined || pinned.length === 0) {
    return { ok: true, paths: [] };
  }
  const verified = await resolvePinnedRealBinary({
    env,
    envVar: "ORCA_BOARD_REAL_GH",
    shimEnvVar: "ORCA_BOARD_GH_SHIM",
    label: "真 gh",
    selfPaths: options?.selfPaths ?? [],
    wrapperMarkers: GH_WRAPPER_MARKERS,
    ...(options?.trustPolicy !== undefined ? { trustPolicy: options.trustPolicy } : {}),
  });
  if (!verified.ok) {
    return verified;
  }
  const out = [verified.path];
  try {
    const resolved = await realpath(verified.path);
    if (resolved !== verified.path) out.push(resolved);
  } catch (err: unknown) {
    if (!isIgnorableFsProbeError(err)) throw err;
  }
  return { ok: true, paths: out };
}

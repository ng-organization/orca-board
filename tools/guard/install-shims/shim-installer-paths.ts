import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
  checkPrivateConfigReadable,
  isExecutableFile,
  verifyExplicitRealBinary,
  verifyGitBinary,
} from "../scan/fs-binary.ts";
import { GH_WRAPPER_MARKERS, GIT_WRAPPER_MARKERS } from "../git-push/shim-config.ts";
import {
  assertSafePathValue,
  assertValidShebangBinary,
  type InstallShimsCliOptions,
} from "./shim-installer-render.ts";
import {
  checkBinaryPathTrust,
  checkPathOwnerTrusted,
  loadSystemPathTrustPolicy,
  verifyBashBinary,
  verifyGhBinary,
  verifyGitleaksBinary,
  verifyNodeBinary,
  type PathTrustPolicy,
} from "./shim-probes.ts";
import { resolvePrivateConfigPath } from "../scan/types.ts";
import { resolveInstallLocationPlan } from "./shim-location-migration.ts";

const SYSTEM_TRUSTED_BIN_DIRS: readonly string[] = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin", // STOPGAP(#1705)
  "/opt/homebrew/bin", // STOPGAP(#1705)
];

export interface InstallShimsParams extends Omit<InstallShimsCliOptions, "showHelp"> {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
}

export interface ResolvedInstallPaths {
  readonly sourceRoot: string;
  readonly binDir: string;
  readonly isDefaultBinDir: boolean;
  readonly installDir: string;
  readonly legacyInstallDir: string;
  readonly bashBin: string;
  readonly nodeBin: string;
  readonly realGit: string;
  readonly realGh: string;
  readonly gitleaksBin: string;
  readonly privateConfig: string;
}

interface WrapperCheckOptions {
  readonly shimEnvVar: string;
  readonly selfPaths: readonly string[];
  readonly wrapperMarkers: readonly string[];
}

function collectAbsoluteSearchDirs(
  priorityDirs: readonly string[],
  pathText: string | undefined,
): readonly string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...priorityDirs, ...(pathText ?? "").split(delimiter)]) {
    const trimmed = dir.trim();
    if (trimmed.length === 0 || !isAbsolute(trimmed)) continue;
    const normalized = resolve(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      dirs.push(normalized);
    }
  }
  return dirs;
}

async function discoverTrustedBinary(params: {
  readonly name: string;
  readonly priorityDirs: readonly string[];
  readonly pathText: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly policy: PathTrustPolicy;
  readonly wrapperCheck?: WrapperCheckOptions;
  readonly verify: (candidate: string) => Promise<string | null>;
}): Promise<{ readonly path: string | null; readonly rejectedReasons: readonly string[] }> {
  const rejectedReasons: string[] = [];
  for (const dir of collectAbsoluteSearchDirs(params.priorityDirs, params.pathText)) {
    const candidate = join(dir, params.name);
    if (!(await isExecutableFile(candidate))) continue;
    if (params.wrapperCheck !== undefined) {
      const notSelf = await verifyExplicitRealBinary({
        candidatePath: candidate,
        env: params.env,
        ...params.wrapperCheck,
      });
      if (!notSelf) continue;
    }
    const trustErr = await checkBinaryPathTrust(candidate, { checkAncestors: true, policy: params.policy });
    if (trustErr !== null) {
      rejectedReasons.push(`${candidate}（${trustErr}）`);
      continue;
    }
    const verifyErr = await params.verify(candidate);
    if (verifyErr !== null) {
      rejectedReasons.push(`${candidate}（${verifyErr}）`);
      continue;
    }
    return { path: candidate, rejectedReasons };
  }
  return { path: null, rejectedReasons };
}

function resolveOptionalAbsolute(raw: string | undefined, cwd: string): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  return resolve(cwd, trimmed);
}

async function validateExplicitBinary(params: {
  readonly candidate: string;
  readonly label: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly policy: PathTrustPolicy;
  readonly wrapperCheck?: WrapperCheckOptions;
  readonly verify: (candidate: string) => Promise<string | null>;
}): Promise<string> {
  assertSafePathValue(params.candidate, `${params.label} 路径`);
  if (!(await isExecutableFile(params.candidate))) {
    throw new Error(`指定的 ${params.label} 不存在或不可执行：${params.candidate}`);
  }
  if (params.wrapperCheck !== undefined) {
    const notSelf = await verifyExplicitRealBinary({
      candidatePath: params.candidate,
      env: params.env,
      ...params.wrapperCheck,
    });
    if (!notSelf) {
      throw new Error(`指定的 ${params.label} 不可执行或指向替身自身：${params.candidate}`);
    }
  }
  const trustErr = await checkBinaryPathTrust(params.candidate, { checkAncestors: false, policy: params.policy });
  if (trustErr !== null) {
    throw new Error(`指定的 ${params.label} 权限不可信：${trustErr}`);
  }
  const verifyErr = await params.verify(params.candidate);
  if (verifyErr !== null) {
    throw new Error(`${params.label} 校验失败（${params.candidate}）：${verifyErr}`);
  }
  return params.candidate;
}

async function resolveSingleBinary(params: {
  readonly name: string;
  readonly label: string;
  readonly flagName: string;
  readonly explicit: string | null;
  readonly priorityDirs: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly policy: PathTrustPolicy;
  readonly wrapperCheck?: WrapperCheckOptions;
  readonly verify: (candidate: string) => Promise<string | null>;
}): Promise<string> {
  if (params.explicit !== null) {
    return validateExplicitBinary({
      candidate: params.explicit,
      label: params.label,
      env: params.env,
      policy: params.policy,
      ...(params.wrapperCheck !== undefined ? { wrapperCheck: params.wrapperCheck } : {}),
      verify: params.verify,
    });
  }
  const found = await discoverTrustedBinary({
    name: params.name,
    priorityDirs: params.priorityDirs,
    pathText: params.env["PATH"],
    env: params.env,
    policy: params.policy,
    ...(params.wrapperCheck !== undefined ? { wrapperCheck: params.wrapperCheck } : {}),
    verify: params.verify,
  });
  if (found.path === null) {
    const detail =
      found.rejectedReasons.length > 0
        ? `；已跳过的不可信或无效候选：${found.rejectedReasons.join("；")}`
        : "";
    throw new Error(
      `未找到可信的 ${params.label} 可执行文件${detail}；请用 ${params.flagName} <绝对路径> 显式指定。`,
    );
  }
  return found.path;
}

interface TargetToolBinaries {
  readonly bashBin: string;
  readonly realGit: string;
  readonly realGh: string;
  readonly gitleaksBin: string;
}

async function resolveTargetToolBinaries(params: {
  readonly input: InstallShimsParams;
  readonly binDir: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly policy: PathTrustPolicy;
}): Promise<TargetToolBinaries> {
  const { input, binDir, homeDir, env, cwd, policy } = params;
  const gitCheck: WrapperCheckOptions = {
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    selfPaths: [join(binDir, "git")],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
  };
  const ghCheck: WrapperCheckOptions = {
    shimEnvVar: "ORCA_BOARD_GH_SHIM",
    selfPaths: [join(binDir, "gh")],
    wrapperMarkers: GH_WRAPPER_MARKERS,
  };
  const [bashBin, realGit, realGh, gitleaksBin] = await Promise.all([
    resolveSingleBinary({
      name: "bash", label: "bash", flagName: "--bash-bin",
      explicit: resolveOptionalAbsolute(input.bashBin, cwd),
      priorityDirs: SYSTEM_TRUSTED_BIN_DIRS, env, policy,
      verify: (bin) => verifyBashBinary(bin, cwd, env),
    }),
    resolveSingleBinary({
      name: "git", label: "真 git", flagName: "--real-git",
      explicit: resolveOptionalAbsolute(input.realGit, cwd),
      priorityDirs: SYSTEM_TRUSTED_BIN_DIRS, env, policy, wrapperCheck: gitCheck,
      verify: (bin) => verifyGitBinary(bin, cwd, env),
    }),
    resolveSingleBinary({
      name: "gh", label: "真 gh", flagName: "--real-gh",
      explicit: resolveOptionalAbsolute(input.realGh, cwd),
      priorityDirs: SYSTEM_TRUSTED_BIN_DIRS, env, policy, wrapperCheck: ghCheck,
      verify: (bin) => verifyGhBinary(bin, cwd, env),
    }),
    resolveSingleBinary({
      name: "gitleaks", label: "gitleaks", flagName: "--gitleaks-bin",
      explicit: resolveOptionalAbsolute(input.gitleaksBin, cwd),
      priorityDirs: [join(homeDir, ".local", "bin"), ...SYSTEM_TRUSTED_BIN_DIRS], env, policy,
      verify: (bin) => verifyGitleaksBinary(bin, cwd, env),
    }),
  ]);
  assertValidShebangBinary(bashBin);
  return { bashBin, realGit, realGh, gitleaksBin };
}

async function resolveTargetNodeBin(params: {
  readonly explicit: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly policy: PathTrustPolicy;
}): Promise<string> {
  const verify = (bin: string): Promise<string | null> =>
    verifyNodeBinary(bin, params.cwd, params.env);
  if (params.explicit !== null && params.explicit !== process.execPath) {
    return validateExplicitBinary({
      candidate: params.explicit,
      label: "node",
      env: params.env,
      policy: params.policy,
      verify,
    });
  }
  const currentNode = params.explicit ?? process.execPath;
  assertSafePathValue(currentNode, "node 路径");
  if (!(await isExecutableFile(currentNode))) {
    throw new Error(`当前 node 不可执行：${currentNode}`);
  }
  const ownerErr = await checkPathOwnerTrusted(currentNode);
  if (ownerErr !== null) {
    throw new Error(`当前 node 属主不可信：${ownerErr}`);
  }
  const verifyErr = await verify(currentNode);
  if (verifyErr !== null) {
    throw new Error(`node 校验失败（${currentNode}）：${verifyErr}`);
  }
  return currentNode;
}

export async function resolveAllInstallPaths(
  params: InstallShimsParams,
): Promise<ResolvedInstallPaths> {
  const env = params.env ?? process.env;
  const cwd = params.cwd ?? process.cwd();
  const sourceRoot = resolve(cwd, params.sourceRoot ?? resolve(import.meta.dirname, "..", "..", ".."));
  const { homeDir, binDir, isDefaultBinDir, installDir, legacyInstallDir } =
    resolveInstallLocationPlan({
      env,
      cwd,
      ...(params.binDir !== undefined ? { binDir: params.binDir } : {}),
      ...(params.installDir !== undefined ? { installDir: params.installDir } : {}),
    });

  const policy = await loadSystemPathTrustPolicy();
  const nodeBin = await resolveTargetNodeBin({ explicit: resolveOptionalAbsolute(params.nodeBin, cwd), env, cwd, policy });
  const privateConfig =
    resolveOptionalAbsolute(params.privateConfig, cwd) ?? resolvePrivateConfigPath(env, homeDir);
  assertSafePathValue(privateConfig, "本机私人词配置路径");
  const privErr = await checkPrivateConfigReadable(privateConfig);
  if (privErr !== null) {
    throw new Error(`本机私人词配置不可用（${privateConfig}：${privErr}），请先按 docs/privacy-words.md 配置。`);
  }
  const tools = await resolveTargetToolBinaries({ input: params, binDir, homeDir, env, cwd, policy });
  return { sourceRoot, binDir, isDefaultBinDir, installDir, legacyInstallDir, nodeBin, privateConfig, ...tools };
}

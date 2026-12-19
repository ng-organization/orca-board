import { readFile, realpath, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { formatUnknownError } from "../../quality/check-shared.ts";
import { runGitleaksStdin } from "@orca-board/leak-scan";
import { captureCommand, isIgnorableFsProbeError } from "../scan/types.ts";
import {
  loadMacOsGroupMembersLookup,
  type GroupMembersLookupResult,
} from "./macos-group-members.ts";

export interface PathTrustPolicy {
  readonly currentUid: number;
  readonly currentGid: number;
  readonly isExclusiveUserPrivateGroup: (gid: number) => boolean;
  readonly lookupGroupMembers?: (gid: number) => GroupMembersLookupResult;
}

function buildProbeGitHubToken(): string {
  return ["ghp", "_", "InstallProbe9", "AbCdEf1234", "GhIjKl5678", "MnOpQr90"].join("");
}

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/u.test(raw)) return null;
  return Number(raw);
}

function findGroupMembersByGid(etcGroupText: string, gid: number): readonly string[] | null {
  for (const rawLine of etcGroupText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length >= 4 && parseNonNegativeInt(parts[2]) === gid) {
      return (parts[3] ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
  }
  return null;
}

function hasOtherPrimaryGidUser(etcPasswdText: string, gid: number, currentUid: number): boolean {
  for (const rawLine of etcPasswdText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 4) continue;
    if (parseNonNegativeInt(parts[3]) === gid && parseNonNegativeInt(parts[2]) !== currentUid) {
      return true;
    }
  }
  return false;
}

export function isExclusiveUpgFromEtc(params: {
  readonly gid: number;
  readonly currentUid: number;
  readonly username: string;
  readonly etcGroupText: string;
  readonly etcPasswdText: string;
}): boolean {
  if (params.username.length === 0) return false;
  const members = findGroupMembersByGid(params.etcGroupText, params.gid);
  if (members === null || members.some((member) => member !== params.username)) {
    return false;
  }
  return !hasOtherPrimaryGidUser(params.etcPasswdText, params.gid, params.currentUid);
}

async function readOptionalEtcFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (isIgnorableFsProbeError(err)) return null;
    throw err;
  }
}

function getProcessUidGid(): { readonly currentUid: number; readonly currentGid: number } {
  return {
    currentUid: typeof process.getuid === "function" ? process.getuid() : 0,
    currentGid: typeof process.getgid === "function" ? process.getgid() : 0,
  };
}

export async function loadSystemPathTrustPolicy(): Promise<PathTrustPolicy> {
  const { currentUid, currentGid } = getProcessUidGid();
  if (process.platform === "darwin") {
    return {
      currentUid,
      currentGid,
      isExclusiveUserPrivateGroup: (): boolean => false,
      lookupGroupMembers: await loadMacOsGroupMembersLookup(),
    };
  }
  let username = "";
  try {
    username = userInfo().username;
  } catch (err: unknown) {
    if (!isIgnorableFsProbeError(err)) throw err;
  }
  const [etcGroupText, etcPasswdText] = await Promise.all([
    readOptionalEtcFile("/etc/group"),
    readOptionalEtcFile("/etc/passwd"),
  ]);
  const cache = new Map<number, boolean>();
  const isExclusiveUserPrivateGroup = (gid: number): boolean => {
    const cached = cache.get(gid);
    if (cached !== undefined) return cached;
    const result =
      etcGroupText !== null &&
      etcPasswdText !== null &&
      isExclusiveUpgFromEtc({ gid, currentUid, username, etcGroupText, etcPasswdText });
    cache.set(gid, result);
    return result;
  };
  return { currentUid, currentGid, isExclusiveUserPrivateGroup };
}

function formatGroupLabel(gid: number, groupName?: string): string {
  const trimmed = groupName?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? `${trimmed}(gid=${String(gid)})` : `gid=${String(gid)}`;
}

function evaluateGroupMembersTrust(params: {
  readonly targetPath: string;
  readonly gid: number;
  readonly modeOctal: string;
  readonly kindLabel: string;
  readonly currentUid: number;
  readonly lookup: GroupMembersLookupResult;
}): string | null {
  const groupDesc = formatGroupLabel(params.gid, params.lookup.groupName);
  if (!params.lookup.ok) {
    return `${params.kindLabel}存在无法确认独占的用户组写权限（${params.targetPath}，mode=${params.modeOctal}，组=${groupDesc}：${params.lookup.reason}），请执行 chmod g-w 收紧权限`;
  }
  const otherMembers = params.lookup.members.filter((m) => m.uid !== 0 && m.uid !== params.currentUid);
  if (otherMembers.length === 0) return null;
  const otherDesc = otherMembers.map((m) => `${m.name}(uid=${String(m.uid)})`).join("、");
  return `${params.kindLabel}存在共享用户组写权限（${params.targetPath}，mode=${params.modeOctal}，组=${groupDesc}，包含其他账号：${otherDesc}），请执行 chmod g-w 收紧权限`;
}

export function evaluateStatTrust(params: {
  readonly targetPath: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly kindLabel: string;
  readonly policy: PathTrustPolicy;
}): string | null {
  if (params.uid !== 0 && params.uid !== params.policy.currentUid) {
    return `${params.kindLabel}属主不可信（${params.targetPath}，uid=${String(params.uid)}，仅允许 root 或当前账号）`;
  }
  const modeOctal = (params.mode & 0o7777).toString(8).padStart(4, "0");
  if ((params.mode & 0o002) !== 0) {
    return `${params.kindLabel}存在 other 写权限（${params.targetPath}，mode=${modeOctal}），请执行 chmod o-w 收紧权限`;
  }
  if ((params.mode & 0o020) !== 0) {
    if (params.policy.lookupGroupMembers !== undefined) {
      return evaluateGroupMembersTrust({
        targetPath: params.targetPath,
        gid: params.gid,
        modeOctal,
        kindLabel: params.kindLabel,
        currentUid: params.policy.currentUid,
        lookup: params.policy.lookupGroupMembers(params.gid),
      });
    }
    const isRootPrivateGroup = params.uid === 0 && params.gid === 0;
    const isUserPrivateGroup =
      params.uid === params.policy.currentUid &&
      params.gid === params.policy.currentGid &&
      params.policy.isExclusiveUserPrivateGroup(params.gid);
    if (!isRootPrivateGroup && !isUserPrivateGroup) {
      return `${params.kindLabel}存在共享用户组写权限（${params.targetPath}，mode=${modeOctal}，gid=${String(params.gid)}），请执行 chmod g-w 收紧权限`;
    }
  }
  return null;
}

async function checkSinglePathTrust(
  targetPath: string,
  resolvePolicy: (uid: number, mode: number) => Promise<PathTrustPolicy>,
  kindLabel: string,
): Promise<string | null> {
  let info;
  try {
    info = await stat(targetPath);
  } catch (err: unknown) {
    return `无法检查${kindLabel}权限（${targetPath}：${formatUnknownError(err)}）`;
  }
  const policy = await resolvePolicy(info.uid, info.mode);
  return evaluateStatTrust({
    targetPath,
    uid: info.uid,
    gid: info.gid,
    mode: info.mode,
    kindLabel,
    policy,
  });
}

async function checkAncestorsTrust(
  targetPath: string,
  resolvePolicy: (uid: number, mode: number) => Promise<PathTrustPolicy>,
): Promise<string | null> {
  let cursor = dirname(targetPath);
  for (;;) {
    const err = await checkSinglePathTrust(cursor, resolvePolicy, "父目录");
    if (err !== null) return err;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

/**
 * 校验二进制路径安全性（按 OpenSSH StrictModes UPG 规则）：
 * - 属主必须为 root 或当前账号；other 写位（mode & 0o002，含 /tmp 的 1777）一律拒绝；
 * - group 写位（mode & 0o020）仅在 root:root 或经 /etc/group+/etc/passwd 确认的当前账号独占私有组（UPG）时放行，共享组一律拒绝；
 * - 未显式注入 policy 时按需懒加载组员表：仅在属主合法、无 other 写位且存在 group 写位时才读系统组信息；
 * - checkAncestors=true（自动发现模式）时递归核对原始路径与 realpath 的各级父目录直至 /。
 */
export async function checkBinaryPathTrust(
  candidatePath: string,
  options: { readonly checkAncestors: boolean; readonly policy?: PathTrustPolicy },
): Promise<string | null> {
  if (!isAbsolute(candidatePath)) return `路径必须是绝对路径：${candidatePath}`;
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(candidatePath);
  } catch (err: unknown) {
    return `无法解析真实路径（${candidatePath}：${formatUnknownError(err)}）`;
  }
  let cachedPolicy = options.policy;
  const resolvePolicy = async (uid: number, mode: number): Promise<PathTrustPolicy> => {
    if (options.policy !== undefined) return options.policy;
    const ids = getProcessUidGid();
    const needsGroup =
      (uid === 0 || uid === ids.currentUid) && (mode & 0o002) === 0 && (mode & 0o020) !== 0;
    if (!needsGroup) return { ...ids, isExclusiveUserPrivateGroup: (): boolean => false };
    cachedPolicy ??= await loadSystemPathTrustPolicy();
    return cachedPolicy;
  };
  const selfErr = await checkSinglePathTrust(resolvedPath, resolvePolicy, "目标文件");
  if (selfErr !== null || !options.checkAncestors) return selfErr;
  const origAncErr = await checkAncestorsTrust(candidatePath, resolvePolicy);
  if (origAncErr !== null || resolvedPath === candidatePath) return origAncErr;
  return checkAncestorsTrust(resolvedPath, resolvePolicy);
}

export async function checkPathOwnerTrusted(candidatePath: string): Promise<string | null> {
  const { currentUid } = getProcessUidGid();
  let info;
  try {
    info = await stat(await realpath(candidatePath));
  } catch (err: unknown) {
    return `无法检查目标文件属主（${candidatePath}：${formatUnknownError(err)}）`;
  }
  if (info.uid !== 0 && info.uid !== currentUid) {
    return `目标文件属主不可信（${candidatePath}，uid=${String(info.uid)}，仅允许 root 或当前账号）`;
  }
  return null;
}

export async function verifyNodeBinary(
  nodeBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureCommand(nodeBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/^v\d+\.\d+\.\d+/i.test(res.stdout.trim())) {
    return "指定的 node 可执行文件无效（--version 校验失败）";
  }
  return null;
}

export async function verifyBashBinary(
  bashBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureCommand(bashBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/\bbash\b/i.test(res.stdout)) {
    return "指定的 bash 可执行文件无效（--version 校验失败）";
  }
  return null;
}

export async function verifyGhBinary(
  ghBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureCommand(ghBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/^gh version\s+\d+\.\d+/i.test(res.stdout.trim())) {
    return "指定的 gh 可执行文件无效（--version 校验失败）";
  }
  return null;
}

export async function verifyGitleaksBinary(
  gitleaksBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const verRes = await captureCommand(gitleaksBin, ["version"], cwd, env);
  if (verRes.exitCode !== 0 || !/^v?\d+\.\d+\.\d+/i.test(verRes.stdout.trim())) {
    return "指定的 gitleaks 可执行文件无效（version 校验失败）";
  }
  const probeOutcome = await runGitleaksStdin({
    mode: "default",
    input: Buffer.from(`token=${buildProbeGitHubToken()}\n`, "utf8"),
    env,
    gitleaksBin,
  });
  if (
    probeOutcome.kind !== "leaks" ||
    !probeOutcome.findings.some((finding) => finding.RuleID === "github-pat")
  ) {
    return "指定的 gitleaks 探针校验失败（未能检出测试密钥，怀疑为无效或伪造二进制）";
  }
  return null;
}

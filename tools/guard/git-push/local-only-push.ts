// 带「只许推本机」记号（ORCA_BOARD_PUSH_LOCAL_ONLY=1）的角色，推向本机路径以外或认不出目标的一律拒。
// 必须在启动真 git push 之前找全本次推送实际要去的全部地址，避免多地址推送先把排前面的本机裸仓写进去。
import type { GitCommandPlan } from "./git-push-args.ts";

const LOCAL_ONLY_PUSH_ENV = "ORCA_BOARD_PUSH_LOCAL_ONLY";

type Env = Readonly<Record<string, string | undefined>>;
type PushPlan = Extract<GitCommandPlan, { readonly kind: "push" }>;
type ReadOnlyGitRunner = (
  args: readonly string[],
) => Promise<{ readonly exitCode: number; readonly stdout: string }>;

interface LocalOnlyPushContext {
  readonly env: Env;
  readonly writeStderr: (text: string) => void;
}

type LocalOnlyMode = "off" | "on" | "invalid";

const OUTSIDE_TARGET_REFUSAL =
  `已拦下 git push：当前角色带了只许推本机记号（${LOCAL_ONLY_PUSH_ENV}=1），` +
  "本次推送的目标地址不在本机或无法确认为本机路径。需要往外推请交给负责人或工人推送。\n";

const INVALID_MARKER_REFUSAL =
  `已拦下 git push：只许推本机记号（${LOCAL_ONLY_PUSH_ENV}）取值无法识别（仅支持 1 或留空），` +
  "按只许推本机限制拒绝推送。需要往外推请交给负责人或工人推送。\n";

const SAFE_RECURSE_SUBMODULES_RE = /^(?:false|no|off|0|check)$/iu;
const FALSE_CONFIG_BOOL_RE = /^(?:false|no|off|0*)$/iu;

function readLocalOnlyMode(env: Env): LocalOnlyMode {
  const raw = env[LOCAL_ONLY_PUSH_ENV];
  if (raw === undefined || raw === "") return "off";
  return raw === "1" ? "on" : "invalid";
}

/** 交给真 git 时要带过去的只许推本机记号；未设或空串时不带。 */
export function localOnlyPushEnv(env: Env): Record<string, string> {
  const raw = env[LOCAL_ONLY_PUSH_ENV];
  return raw === undefined || raw === "" ? {} : { [LOCAL_ONLY_PUSH_ENV]: raw };
}

function isLocalFileUrl(rawUrl: string): boolean {
  const afterScheme = rawUrl.slice("file://".length);
  const filePath = afterScheme.startsWith("localhost/")
    ? afterScheme.slice("localhost".length)
    : afterScheme;
  return filePath.startsWith("/") && !filePath.startsWith("//") && filePath.length > 1;
}

function isLocalPushTargetUrl(rawUrl: string): boolean {
  if (rawUrl.length === 0 || /[\0\r\n\\]/u.test(rawUrl) || /%00/iu.test(rawUrl)) {
    return false;
  }
  if (rawUrl.includes("::")) return false;
  if (rawUrl.startsWith("file://")) return isLocalFileUrl(rawUrl);
  if (rawUrl === "." || rawUrl === "..") return true;
  if (rawUrl.startsWith("/")) return !rawUrl.startsWith("//");
  return rawUrl.startsWith("./") || rawUrl.startsWith("../");
}

interface CliPushScanState {
  repoFlag: string | undefined;
  recurseSubmodules: string | undefined;
  positionalTarget: string | undefined;
  afterDoubleDash: boolean;
}

function isShortOptionTakingNextValue(arg: string): boolean {
  const cluster = arg.slice(1);
  return cluster.endsWith("o") && !cluster.slice(0, -1).includes("o");
}

function stepShortPushArg(args: readonly string[], index: number, arg: string): number | null {
  if (!isShortOptionTakingNextValue(arg)) return index + 1;
  return args[index + 1] === undefined ? null : index + 2;
}

function stepLongPushArg(
  args: readonly string[],
  index: number,
  arg: string,
  state: CliPushScanState,
): number | null {
  if (arg === "--no-repo") {
    state.repoFlag = undefined;
    return index + 1;
  }
  if (arg === "--no-recurse-submodules") {
    state.recurseSubmodules = "no";
    return index + 1;
  }
  if (arg.startsWith("--repo=")) {
    state.repoFlag = arg.slice("--repo=".length);
    return index + 1;
  }
  if (arg.startsWith("--recurse-submodules=")) {
    state.recurseSubmodules = arg.slice("--recurse-submodules=".length);
    return index + 1;
  }
  if (arg === "--repo" || arg === "--recurse-submodules" || arg === "--push-option") {
    const val = args[index + 1];
    if (val === undefined) return null;
    if (arg === "--repo") state.repoFlag = val;
    if (arg === "--recurse-submodules") state.recurseSubmodules = val;
    return index + 2;
  }
  return index + 1;
}

function stepCliPushArg(
  args: readonly string[],
  index: number,
  arg: string,
  state: CliPushScanState,
): number | null {
  if (state.afterDoubleDash) {
    state.positionalTarget ??= arg;
    return index + 1;
  }
  if (arg === "--") {
    state.afterDoubleDash = true;
    return index + 1;
  }
  if (arg.startsWith("--")) return stepLongPushArg(args, index, arg, state);
  if (arg.startsWith("-") && arg.length >= 2) return stepShortPushArg(args, index, arg);
  state.positionalTarget ??= arg;
  return index + 1;
}

function extractCliPushTarget(
  sanitizedPushArgs: readonly string[],
):
  | {
      readonly ok: true;
      readonly target: string | undefined;
      readonly recurseSubmodules: string | undefined;
    }
  | { readonly ok: false } {
  const state: CliPushScanState = {
    repoFlag: undefined,
    recurseSubmodules: undefined,
    positionalTarget: undefined,
    afterDoubleDash: false,
  };
  for (let i = 0; i < sanitizedPushArgs.length; ) {
    const arg = sanitizedPushArgs[i];
    if (arg === undefined) break;
    const next = stepCliPushArg(sanitizedPushArgs, i, arg, state);
    if (next === null) return { ok: false };
    i = next;
  }
  if (
    state.recurseSubmodules !== undefined &&
    !SAFE_RECURSE_SUBMODULES_RE.test(state.recurseSubmodules)
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    target: state.positionalTarget ?? state.repoFlag,
    recurseSubmodules: state.recurseSubmodules,
  };
}

interface UrlRewriteGroup {
  readonly base: string;
  readonly prefixes: string[];
}

interface RemoteConfigRecord {
  readonly urls: string[];
  readonly pushUrls: string[];
  hasCustomTransport: boolean;
}

interface PushConfigSnapshot {
  readonly remotes: ReadonlyMap<string, RemoteConfigRecord>;
  readonly valuesByKey: ReadonlyMap<string, readonly (string | null)[]>;
  readonly insteadOfGroups: readonly UrlRewriteGroup[];
  readonly pushInsteadOfGroups: readonly UrlRewriteGroup[];
  readonly configRecurseSubmodules: string | undefined;
}

function getOrCreateRemote(
  remotes: Map<string, RemoteConfigRecord>,
  name: string,
): RemoteConfigRecord {
  const existing = remotes.get(name);
  if (existing !== undefined) return existing;
  const created: RemoteConfigRecord = { urls: [], pushUrls: [], hasCustomTransport: false };
  remotes.set(name, created);
  return created;
}

function recordRemoteField(
  remotes: Map<string, RemoteConfigRecord>,
  key: string,
  value: string | null,
): boolean {
  if (!key.startsWith("remote.")) return true;
  const lastDot = key.lastIndexOf(".");
  if (lastDot <= "remote.".length) return true;
  const remoteName = key.slice("remote.".length, lastDot);
  const field = key.slice(lastDot + 1);
  const record = getOrCreateRemote(remotes, remoteName);
  if (field === "url") {
    if (value === null) return false;
    record.urls.push(value);
    return true;
  }
  if (field === "pushurl") {
    if (value === null) return false;
    record.pushUrls.push(value);
    return true;
  }
  if (field === "vcs" || field === "receivepack") record.hasCustomTransport = true;
  return true;
}

function appendUrlRewriteRule(groups: UrlRewriteGroup[], base: string, prefix: string): void {
  const existing = groups.find((group) => group.base === base);
  if (existing !== undefined) {
    existing.prefixes.push(prefix);
    return;
  }
  groups.push({ base, prefixes: [prefix] });
}

function recordUrlRewriteField(
  insteadOfGroups: UrlRewriteGroup[],
  pushInsteadOfGroups: UrlRewriteGroup[],
  key: string,
  value: string | null,
): boolean {
  if (
    key.startsWith("url.") &&
    key.endsWith(".insteadof") &&
    key.length >= "url..insteadof".length
  ) {
    if (value === null) return false;
    appendUrlRewriteRule(insteadOfGroups, key.slice("url.".length, -".insteadof".length), value);
    return true;
  }
  if (
    key.startsWith("url.") &&
    key.endsWith(".pushinsteadof") &&
    key.length >= "url..pushinsteadof".length
  ) {
    if (value === null) return false;
    appendUrlRewriteRule(
      pushInsteadOfGroups,
      key.slice("url.".length, -".pushinsteadof".length),
      value,
    );
    return true;
  }
  return true;
}

function nextConfigRecurseSubmodules(
  current: string | undefined,
  key: string,
  value: string | null,
): string | undefined {
  if (key === "submodule.recurse") {
    return value !== null && FALSE_CONFIG_BOOL_RE.test(value) ? "no" : "on-demand";
  }
  if (key === "push.recursesubmodules") {
    return value ?? "invalid";
  }
  return current;
}

function parsePushConfigNullList(stdout: string): PushConfigSnapshot | null {
  const remotes = new Map<string, RemoteConfigRecord>();
  const valuesByKey = new Map<string, (string | null)[]>();
  const insteadOfGroups: UrlRewriteGroup[] = [];
  const pushInsteadOfGroups: UrlRewriteGroup[] = [];
  let configRecurseSubmodules: string | undefined;

  for (const entry of stdout.split("\0")) {
    if (entry.length === 0) continue;
    const nl = entry.indexOf("\n");
    const key = nl === -1 ? entry : entry.slice(0, nl);
    const value = nl === -1 ? null : entry.slice(nl + 1);
    if (!recordRemoteField(remotes, key, value)) return null;
    if (!recordUrlRewriteField(insteadOfGroups, pushInsteadOfGroups, key, value)) return null;
    configRecurseSubmodules = nextConfigRecurseSubmodules(configRecurseSubmodules, key, value);
    const list = valuesByKey.get(key);
    if (list !== undefined) list.push(value);
    else valuesByKey.set(key, [value]);
  }
  return {
    remotes,
    valuesByKey,
    insteadOfGroups,
    pushInsteadOfGroups,
    configRecurseSubmodules,
  };
}

async function readPushConfigSnapshot(
  globalArgs: readonly string[],
  runGit: ReadOnlyGitRunner,
): Promise<PushConfigSnapshot | null> {
  const res = await runGit([...globalArgs, "config", "--list", "-z"]);
  if (res.exitCode !== 0) return null;
  return parsePushConfigNullList(res.stdout);
}

function lastConfigValue(
  snapshot: PushConfigSnapshot,
  key: string,
): string | null | undefined {
  const list = snapshot.valuesByKey.get(key);
  return list === undefined || list.length === 0 ? undefined : list[list.length - 1];
}

function hasUnsafeConfigRecurseSubmodules(snapshot: PushConfigSnapshot): boolean {
  const pushRecurse = lastConfigValue(snapshot, "push.recursesubmodules");
  if (
    pushRecurse !== undefined &&
    (pushRecurse === null || !SAFE_RECURSE_SUBMODULES_RE.test(pushRecurse))
  ) {
    return true;
  }
  return (
    snapshot.configRecurseSubmodules !== undefined &&
    !SAFE_RECURSE_SUBMODULES_RE.test(snapshot.configRecurseSubmodules)
  );
}

async function resolveDefaultPushTarget(
  globalArgs: readonly string[],
  snapshot: PushConfigSnapshot,
  runGit: ReadOnlyGitRunner,
): Promise<string | null> {
  const head = await runGit([...globalArgs, "symbolic-ref", "-q", "HEAD"]);
  if (head.exitCode !== 0 && head.exitCode !== 1) return null;
  const symbolic = head.exitCode === 0 ? head.stdout.replace(/\r?\n$/u, "") : "";
  const branch = symbolic.startsWith("refs/heads/")
    ? symbolic.slice("refs/heads/".length)
    : null;
  const candidates =
    branch !== null
      ? [
          lastConfigValue(snapshot, `branch.${branch}.pushremote`),
          lastConfigValue(snapshot, "remote.pushdefault"),
          lastConfigValue(snapshot, `branch.${branch}.remote`),
        ]
      : [lastConfigValue(snapshot, "remote.pushdefault")];
  for (const candidate of candidates) {
    if (candidate === null) return null;
    if (candidate !== undefined) return candidate;
  }
  const [onlyRemote, ...others] = [...snapshot.remotes.keys()];
  return onlyRemote !== undefined && others.length === 0 ? onlyRemote : "origin";
}

function longestMatchingPrefixLen(
  url: string,
  prefixes: readonly string[],
  bestLen: number,
): number {
  let nextBest = bestLen;
  for (const prefix of prefixes) {
    if (prefix.length > nextBest && url.startsWith(prefix)) {
      nextBest = prefix.length;
    }
  }
  return nextBest;
}

function applyLongestUrlRewrite(url: string, groups: readonly UrlRewriteGroup[]): string | null {
  let matchedBase: string | null = null;
  let bestLen = -1;
  for (const group of groups) {
    const groupBest = longestMatchingPrefixLen(url, group.prefixes, bestLen);
    if (groupBest > bestLen) {
      matchedBase = group.base;
      bestLen = groupBest;
    }
  }
  return matchedBase === null ? null : `${matchedBase}${url.slice(bestLen)}`;
}

function splitLinesPreservingEmpty(stdout: string): readonly string[] {
  const normalized = stdout.replace(/\r\n/gu, "\n");
  if (normalized.length === 0) return [];
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return body.split("\n");
}

async function resolveConfiguredRemotePushUrls(
  remoteName: string,
  record: RemoteConfigRecord,
  globalArgs: readonly string[],
  runGit: ReadOnlyGitRunner,
): Promise<readonly string[] | null> {
  if (record.hasCustomTransport) return null;
  const activeRaw = record.pushUrls.length > 0 ? record.pushUrls : record.urls;
  if (activeRaw.length === 0 || activeRaw.some((u) => u.length === 0)) return null;
  const remoteArg = remoteName.startsWith("-") ? ["--", remoteName] : [remoteName];
  const res = await runGit([
    ...globalArgs,
    "remote",
    "get-url",
    "--push",
    "--all",
    ...remoteArg,
  ]);
  if (res.exitCode !== 0) return null;
  const urls = splitLinesPreservingEmpty(res.stdout);
  return urls.length > 0 ? urls : null;
}

function isBareNameMatchingRewritePrefix(
  target: string,
  snapshot: PushConfigSnapshot,
): boolean {
  if (target.includes("/")) return false;
  const groups = [...snapshot.pushInsteadOfGroups, ...snapshot.insteadOfGroups];
  return groups.some((group) => group.prefixes.includes(target));
}

async function resolveAllPushTargetUrls(
  plan: PushPlan,
  runGit: ReadOnlyGitRunner,
): Promise<readonly string[] | null> {
  const cliTargetRes = extractCliPushTarget(plan.sanitizedPushArgs);
  if (!cliTargetRes.ok) return null;
  const snapshot = await readPushConfigSnapshot(plan.globalArgs, runGit);
  if (snapshot === null) return null;
  if (
    cliTargetRes.recurseSubmodules === undefined &&
    hasUnsafeConfigRecurseSubmodules(snapshot)
  ) {
    return null;
  }
  const target =
    cliTargetRes.target !== undefined
      ? cliTargetRes.target
      : await resolveDefaultPushTarget(plan.globalArgs, snapshot, runGit);
  if (target === null || target.length === 0) return null;

  const configured = snapshot.remotes.get(target);
  if (configured !== undefined) {
    return resolveConfiguredRemotePushUrls(target, configured, plan.globalArgs, runGit);
  }
  if (isBareNameMatchingRewritePrefix(target, snapshot)) return null;
  const rewritten =
    applyLongestUrlRewrite(target, snapshot.pushInsteadOfGroups) ??
    applyLongestUrlRewrite(target, snapshot.insteadOfGroups) ??
    target;
  return [rewritten];
}

export async function blockLocalOnlyCommand(
  plan: PushPlan,
  runGit: ReadOnlyGitRunner,
  ctx: LocalOnlyPushContext,
): Promise<boolean> {
  const mode = readLocalOnlyMode(ctx.env);
  if (mode === "off") return false;
  if (mode === "invalid") {
    ctx.writeStderr(INVALID_MARKER_REFUSAL);
    return true;
  }
  const urls = await resolveAllPushTargetUrls(plan, runGit);
  if (urls === null || urls.length === 0 || !urls.every(isLocalPushTargetUrl)) {
    ctx.writeStderr(OUTSIDE_TARGET_REFUSAL);
    return true;
  }
  return false;
}

export function blockLocalOnlyHookUrl(
  remoteUrl: string | undefined,
  ctx: LocalOnlyPushContext,
): boolean {
  const mode = readLocalOnlyMode(ctx.env);
  if (mode === "off") return false;
  if (mode === "invalid") {
    ctx.writeStderr(INVALID_MARKER_REFUSAL);
    return true;
  }
  if (remoteUrl === undefined || !isLocalPushTargetUrl(remoteUrl)) {
    ctx.writeStderr(OUTSIDE_TARGET_REFUSAL);
    return true;
  }
  return false;
}

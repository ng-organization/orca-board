// 角色在推送时的规矩：只许改写自己那条分支。怎么判只有一份，在 @orca-board/outbound-args 的 judgeGitPush；
// 这里负责把「命令上写的 + 仓库设置里写的」和「git 真要更新的」两样交给它判，再把结果写成人话。
import {
  isGitRemoteUrlLike,
  judgeGitPush,
  parseGitPushInvocation,
  parseGitPushRefspec,
  type GitPushJudgement,
  type ParsedGitRefspec,
} from "@orca-board/outbound-args";
import type { PrePushUpdate } from "../../guard-shared.ts";
import { isZeroSha } from "../scan/types.ts";

type Env = Readonly<Record<string, string | undefined>>;
type RunGit = (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string }>;

const ROLE_ENV = "ORCA_ROLE";
const ROLE_BRANCH_ENV = "ORCA_ROLE_BRANCH";
/** 替身告诉自己的钩子：命令上带了 `--force-with-lease`。只用来选报错的话，不影响拦不拦。 */
const LEASED_ENV = "ORCA_BOARD_PUSH_LEASED";

export interface PushRole {
  /** 角色自己那条分支；起角色的一方没给就是 null，这里不猜。 */
  readonly ownBranch: string | null;
  readonly leased?: boolean;
}

type RefusalCode =
  | Extract<GitPushJudgement, { readonly decision: "deny" }>["code"]
  | "lease_unclear"
  | "remote_not_contained"
  | "unknown_remote"
  | "settings_unreadable";

const REFUSAL_TEXT: Readonly<Record<RefusalCode, string>> = {
  force_push: "不能强推（写在命令上、写在设置里都算）",
  whole_repository: "不能整库推、通配符推或者顺带清理远端分支",
  remote_not_named: "没写推到哪个远端",
  branch_not_named: "没写推哪条分支",
  branch_unclear: "看不出推到哪条分支",
  protected_branch: "不能直接推主干",
  mixed_delete: "不能删远端分支",
  delete_remote: "不能删远端分支",
  own_branch_unknown: `不知道哪条分支是你的（${ROLE_BRANCH_ENV} 没给），不能用 --force-with-lease`,
  not_own_branch: "--force-with-lease 只能用在自己那条分支上",
  lease_with_tags: "--force-with-lease 不能顺带推标签",
  lease_unclear: "--force-with-lease 只能推到有名字的远端，也不能顺带推标签或子模块",
  checks_skipped: "不能跳过推送前的检查（--no-verify）",
  remote_not_contained: "远端有你没取回的提交，或者这次会改写远端已有的内容（比如同名标签已经存在）",
  unrecognized: "有认不出来的写法（选项要写全名）",
  unknown_remote: "仓库设置里没有这个远端",
  settings_unreadable: "读不出仓库的推送设置，不能查就不推",
};

/** 有角色记号才是角色在推；没有就是人在推，返回 undefined，一切照旧。 */
export function readPushRole(env: Env): PushRole | undefined {
  if ((env[ROLE_ENV] ?? "") === "") return undefined;
  const ownBranch = env[ROLE_BRANCH_ENV] ?? "";
  return { ownBranch: ownBranch === "" ? null : ownBranch, ...(env[LEASED_ENV] === "1" ? { leased: true } : {}) };
}

/** 交给真 git 时要带过去的角色变量；人在推时一个也不带。 */
export function roleEnv(env: Env, pushArgs: readonly string[] = []): Record<string, string> {
  if (readPushRole(env) === undefined) return {};
  const forwarded = Object.fromEntries(
    [ROLE_ENV, ROLE_BRANCH_ENV].flatMap((key) => {
      const value = env[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );
  return hasLease(pushArgs) ? { ...forwarded, [LEASED_ENV]: "1" } : forwarded;
}

export function formatRoleRefusal(code: RefusalCode, { ownBranch }: PushRole): string {
  const reason = `已拦下 git push：${REFUSAL_TEXT[code]}。`;
  if (code === "remote_not_contained") return `${reason}\n先 git fetch，把远端的新内容合进来再推；标签换个新名字。\n`;
  const lines = [reason, "普通推送这样写：git push origin <分支>"];
  if (ownBranch !== null) lines.push(`改写自己的分支这样写：git push --force-with-lease origin ${ownBranch}`);
  return `${lines.join("\n")}\n`;
}

function hasLease(pushArgs: readonly string[]): boolean {
  return pushArgs.some((arg) => arg.startsWith("--force-with-lease"));
}

function judge(pushArgs: readonly string[], role: PushRole, protectedBranches: readonly string[]): RefusalCode | null {
  const judged = judgeGitPush(pushArgs, { ownBranch: role.ownBranch, protectedBranches });
  if (judged.decision === "deny") return judged.code;
  return judged.decision === "ask" && hasLease(pushArgs) ? "lease_unclear" : null;
}

/** 这几个原因说的是带保护的强推。人敲的是普通推送时，钩子改说远端那头的实情。 */
const LEASE_REFUSALS: ReadonlySet<RefusalCode> = new Set([
  "own_branch_unknown",
  "not_own_branch",
  "lease_with_tags",
  "lease_unclear",
]);

type PushSettings = ReadonlyMap<string, readonly string[]>;

/** 一次读全，跟真 git 推送时看到的是同一份；读不出来返回 null。 */
async function readSettings(globalArgs: readonly string[], runGit: RunGit): Promise<PushSettings | null> {
  const res = await runGit([...globalArgs, "config", "--list", "-z"]);
  if (res.exitCode !== 0) return null;
  const settings = new Map<string, string[]>();
  for (const entry of res.stdout.split("\0")) {
    if (entry === "") continue;
    const newline = entry.indexOf("\n");
    // 只写名字、没写值的，git 当 true。
    const [key, value] = newline === -1 ? [entry, "true"] : [entry.slice(0, newline), entry.slice(newline + 1)];
    settings.set(key, [...(settings.get(key) ?? []), value]);
  }
  return settings;
}

function remoteNames(settings: PushSettings): readonly string[] {
  return [...new Set([...settings.keys()].flatMap((key) => /^remote\.(.+)\.[^.]+$/su.exec(key)?.[1] ?? []))];
}

/** 命令上没写远端时 git 会用哪个；读不出签出的分支返回 null。 */
async function defaultRemote(globalArgs: readonly string[], settings: PushSettings, runGit: RunGit): Promise<string | null> {
  const head = await runGit([...globalArgs, "rev-parse", "--symbolic-full-name", "HEAD"]);
  if (head.exitCode !== 0) return null;
  const branch = head.stdout.trim().replace(/^refs\/heads\//u, "");
  const [onlyRemote, ...others] = remoteNames(settings);
  return (
    settings.get(`branch.${branch}.pushremote`)?.at(-1) ??
    settings.get("remote.pushdefault")?.at(-1) ??
    settings.get(`branch.${branch}.remote`)?.at(-1) ??
    (onlyRemote !== undefined && others.length === 0 ? onlyRemote : "origin")
  );
}

/** main，加上本地记着的远端主干名。远端写的是地址时对不上名字，所有远端的主干都算。 */
async function protectedBranchesOf(
  remote: string,
  globalArgs: readonly string[],
  settings: PushSettings,
  runGit: RunGit,
): Promise<readonly string[]> {
  const names = isGitRemoteUrlLike(remote) ? remoteNames(settings) : [remote];
  const heads = await Promise.all(
    names.map(async (name) => {
      const prefix = `refs/remotes/${name}/`;
      const target = (await runGit([...globalArgs, "symbolic-ref", "-q", `${prefix}HEAD`])).stdout.trim();
      return target.startsWith(prefix) ? [target.slice(prefix.length)] : [];
    }),
  );
  return ["main", ...heads.flat()];
}

/** 命令上只写了分支名时，设置里管这条分支的推送规则会替它定去向和要不要强推。 */
function configuredFor(source: string, configured: ParsedGitRefspec): string | null {
  if (configured.source === null || configured.destination === null || configured.negative) return null;
  const [before = "", after] = configured.source.split("*");
  for (const prefix of ["", "refs/", "refs/heads/", "refs/tags/", "refs/remotes/"]) {
    const ref = `${prefix}${source}`;
    const matches =
      after === undefined
        ? ref === before
        : ref.length >= before.length + after.length && ref.startsWith(before) && ref.endsWith(after);
    if (!matches) continue;
    const middle = ref.slice(before.length, ref.length - (after?.length ?? 0));
    const destination = after === undefined ? configured.destination : configured.destination.replace("*", () => middle);
    return `${configured.force ? "+" : ""}${ref}:${destination}`;
  }
  return null;
}

function isTrueSetting(value: string | undefined): boolean {
  return value !== undefined && !/^(?:false|no|off|0*)$/iu.test(value);
}

/** 命令上只写了分支名的那几条，设置把它们换成了什么。 */
function mappedRefspecs(refspecs: readonly ParsedGitRefspec[], configured: readonly string[]): readonly string[] {
  return refspecs.flatMap(({ source, hasExplicitColon }) => {
    if (source === null || hasExplicitColon || /^(?:HEAD|@)$/u.test(source)) return [];
    return configured.flatMap((raw) => {
      const parsed = parseGitPushRefspec(raw);
      // 读不懂的设置原样交过去，由判断函数按认不出来的拒。
      return parsed.ok ? (configuredFor(source, parsed.refspec) ?? []) : raw;
    });
  });
}

/** 设置替这条命令补上的那部分，写成同样意思的推送参数，好交给同一份判断。 */
function argsFromSettings(
  remote: string,
  refspecs: readonly ParsedGitRefspec[],
  leased: boolean,
  settings: PushSettings,
): readonly (readonly string[])[] {
  const mirror = isTrueSetting(settings.get(`remote.${remote}.mirror`)?.at(-1)) ? [["--mirror", "--", remote]] : [];
  const configured = settings.get(`remote.${remote}.push`) ?? [];
  if (refspecs.length > 0) {
    const lease = leased ? ["--force-with-lease"] : [];
    return [...mirror, ...mappedRefspecs(refspecs, configured).map((spec) => [...lease, "--", remote, spec])];
  }
  const matching = configured.length === 0 && settings.get("push.default")?.at(-1) === "matching";
  return [...mirror, ...(matching ? [":"] : configured).map((spec) => ["--", remote, spec])];
}

/** 命令这一道：先看命令上写的，再看设置会替它补上什么。返回拒的原因，不拒返回 null。 */
export async function refuseRoleCommand(
  push: { readonly globalArgs: readonly string[]; readonly pushArgs: readonly string[] },
  role: PushRole,
  runGit: RunGit,
): Promise<RefusalCode | null> {
  const { globalArgs, pushArgs } = push;
  const refusal = judge(pushArgs, role, ["main"]);
  if (refusal !== null) return refusal;
  const plan = parseGitPushInvocation(globalArgs, pushArgs);
  // `--no-repo` 下看不出最后推到哪个远端，按认不出来的算。
  if (plan.kind !== "push" || plan.sanitizedPushArgs.includes("--no-repo")) return "unrecognized";

  const settings = await readSettings(globalArgs, runGit);
  if (settings === null) return "settings_unreadable";
  const remote = plan.remote ?? (await defaultRemote(globalArgs, settings, runGit));
  if (remote === null) return "settings_unreadable";
  if (!isGitRemoteUrlLike(remote) && !settings.has(`remote.${remote}.url`) && !settings.has(`remote.${remote}.pushurl`)) {
    return "unknown_remote";
  }
  const protectedBranches = await protectedBranchesOf(remote, globalArgs, settings, runGit);
  for (const args of [pushArgs, ...argsFromSettings(remote, plan.refspecs, plan.flags.forceWithLease, settings)]) {
    const found = judge(args, role, protectedBranches);
    if (found !== null) return found;
  }
  return null;
}

/**
 * 推送前钩子这一道：git 交过来的是真要更新的分支，不管命令和设置怎么写。
 * 历史不是往前走的，只有自己那条分支可以；本地没有远端那个提交、比不了的也这样算。
 */
export async function refuseRoleUpdates(
  updates: readonly PrePushUpdate[],
  remote: string,
  role: PushRole,
  runGit: RunGit,
): Promise<RefusalCode | null> {
  const settings = await readSettings([], runGit);
  if (settings === null) return "settings_unreadable";
  const protectedBranches = await protectedBranchesOf(remote, [], settings, runGit);
  for (const { localSha, remoteRef, remoteSha } of updates) {
    let args = ["--", remote, `${localSha}:${remoteRef}`];
    if (isZeroSha(localSha)) {
      args = ["--", remote, `:${remoteRef}`];
    } else if (!isZeroSha(remoteSha)) {
      // 标签没有「往前走」一说，动已有的就是改写。
      const movesAhead =
        remoteRef.startsWith("refs/heads/") &&
        (await runGit(["merge-base", "--is-ancestor", remoteSha, localSha])).exitCode === 0;
      if (!movesAhead) args = ["--force-with-lease", ...args];
    }
    const refusal = judge(args, role, protectedBranches);
    if (refusal !== null) return role.leased !== true && LEASE_REFUSALS.has(refusal) ? "remote_not_contained" : refusal;
  }
  return null;
}

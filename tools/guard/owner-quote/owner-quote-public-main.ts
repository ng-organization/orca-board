import {
  DEFAULT_OWNER_QUOTE_DAYS,
  OwnerQuoteCacheError,
  isValidRemoteName,
  listGitRemotes,
  openOwnerQuoteCacheSession,
  openPublicMainSessionForTree,
  resolveNonShimGitBinary,
  resolveRemoteMainTree,
  type OwnerQuoteCheckResult,
  type PublicMainPostingLookup,
  type PublicMainSession,
} from "@orca-board/leak-scan";
import {
  isGitRemoteUrlLike,
  parseGhRepoRef,
  resolveBoundRepoSet,
  type BoundRepoAliasesInput,
} from "@orca-board/outbound-args";

function isNamedPushRemote(remoteName: string, remoteUrl: string): boolean {
  const name = remoteName.trim();
  if (name.length === 0 || !isValidRemoteName(name) || isGitRemoteUrlLike(name)) return false;
  // Per githooks(5), git pre-push passes `$1 == $2` when pushing directly to a URL/path without a remote name.
  const url = remoteUrl.trim();
  return url.length === 0 || name !== url;
}

/**
 * 为 `git push` 解析并打开目标远端 `refs/remotes/<remoteName>/main` 的公开段缓存会话；
 * 未配置远端名、直接推网址、找不到该引用，或推送网址没有确认它有这个提交时返回 `undefined`。
 */
export async function openPushPublicMainSessionIfNeeded(params: {
  readonly cacheDir: string;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly gitBin: string;
  readonly cwd: string;
  readonly gitEnv: Readonly<Record<string, string | undefined>>;
}): Promise<PublicMainSession | undefined> {
  if (!isNamedPushRemote(params.remoteName, params.remoteUrl)) return undefined;
  const tree = await resolveRemoteMainTree({
    gitBin: params.gitBin,
    repoDir: params.cwd,
    remoteName: params.remoteName.trim(),
    pushUrl: params.remoteUrl,
    env: params.gitEnv,
  });
  if (tree.kind === "error") throw new OwnerQuoteCacheError("cache_io_error");
  if (tree.kind !== "found") return undefined;
  return openPublicMainSessionForTree({
    cacheDir: params.cacheDir,
    treeSha: tree.treeSha,
    gitBin: params.gitBin,
    repoDir: params.cwd,
    env: params.gitEnv,
  });
}

function expandEquivalentCanonicals(
  targetCanonical: string,
  options?: {
    readonly boundRepo?: string;
    readonly boundRepoAliases?: BoundRepoAliasesInput;
  },
): ReadonlySet<string> {
  const equivalent = new Set<string>([targetCanonical]);
  const boundRepo = options?.boundRepo?.trim();
  if (boundRepo === undefined || boundRepo.length === 0) return equivalent;
  const resolved = resolveBoundRepoSet(boundRepo, options?.boundRepoAliases);
  if (!resolved.ok || !resolved.set.canonicals.has(targetCanonical)) return equivalent;
  for (const canonical of resolved.set.canonicals) equivalent.add(canonical);
  return equivalent;
}

function preferOrigin(a: string, b: string): number {
  return a === "origin" ? -1 : b === "origin" ? 1 : 0;
}

/**
 * 为 `gh` 外发命令挑选指向目标仓库的本地远端名；配置了 `boundRepo` 与
 * `boundRepoAliases` 且目标仓库属于该等价集合时，同时匹配曾用旧地址/新地址对应的远端，
 * 优先精确匹配目标地址，同级内优先 `origin`。
 */
export function selectGhCandidateRemoteNames(
  remotes: readonly { readonly name: string; readonly url: string }[],
  targetRepo: string | undefined,
  ghHost: string | undefined,
  options?: {
    readonly boundRepo?: string;
    readonly boundRepoAliases?: BoundRepoAliasesInput;
  },
): readonly string[] {
  const trimmedTarget = targetRepo?.trim() ?? "";
  if (trimmedTarget.length === 0) {
    return remotes.length === 1 && remotes[0]?.name === "origin" ? ["origin"] : [];
  }
  const host = ghHost?.trim();
  const normalizedInput =
    host !== undefined && host.length > 0 && !trimmedTarget.includes("://") && trimmedTarget.split("/").length === 2
      ? `${host}/${trimmedTarget}`
      : trimmedTarget;
  const parsedTarget = parseGhRepoRef(normalizedInput);
  if (parsedTarget === null) return [];

  const equivalentCanonicals = expandEquivalentCanonicals(parsedTarget.canonical, options);
  const exact: string[] = [];
  const aliased: string[] = [];
  for (const remote of remotes) {
    const remoteCanonical = parseGhRepoRef(remote.url)?.canonical;
    if (remoteCanonical === parsedTarget.canonical) exact.push(remote.name);
    else if (remoteCanonical !== undefined && equivalentCanonicals.has(remoteCanonical)) {
      aliased.push(remote.name);
    }
  }
  return [...exact.sort(preferOrigin), ...aliased.sort(preferOrigin)];
}

/**
 * 为 `gh` 外发命令解析当前仓库指向目标仓库的远端 `refs/remotes/<remote>/main`
 * 并打开公开段缓存会话；不在仓库内、找不到对应远端或缺少该引用时返回 `undefined`。
 */
export async function openGhPublicMainSessionIfNeeded(params: {
  readonly cacheDir: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly targetRepo: string | undefined;
}): Promise<PublicMainSession | undefined> {
  const rawGit = params.env["ORCA_BOARD_REAL_GIT"]?.trim();
  const hasPinnedGit = rawGit !== undefined && rawGit.length > 0;
  const gitBin = hasPinnedGit ? rawGit : resolveNonShimGitBinary("git", params.env);
  if (!hasPinnedGit && gitBin === "git") return undefined;
  const listed = await listGitRemotes({ gitBin, repoDir: params.cwd, env: params.env });
  if (!listed.ok) throw new OwnerQuoteCacheError("cache_io_error");
  if (!listed.inRepo || listed.remotes.length === 0) return undefined;

  const candidates = selectGhCandidateRemoteNames(
    listed.remotes,
    params.targetRepo,
    params.env["GH_HOST"],
    {
      ...(params.env["ORCA_BOARD_BOUND_REPO"] !== undefined
        ? { boundRepo: params.env["ORCA_BOARD_BOUND_REPO"] }
        : {}),
      ...(params.env["ORCA_BOARD_BOUND_REPO_ALIASES"] !== undefined
        ? { boundRepoAliases: params.env["ORCA_BOARD_BOUND_REPO_ALIASES"] }
        : {}),
    },
  );
  for (const remoteName of candidates) {
    const tree = await resolveRemoteMainTree({
      gitBin,
      repoDir: params.cwd,
      remoteName,
      env: params.env,
    });
    if (tree.kind === "error") throw new OwnerQuoteCacheError("cache_io_error");
    if (tree.kind === "found") {
      return openPublicMainSessionForTree({
        cacheDir: params.cacheDir,
        treeSha: tree.treeSha,
        gitBin,
        repoDir: params.cwd,
        env: params.env,
      });
    }
  }
  return undefined;
}

/**
 * 先用原话库快查是否有命中；有命中时再按需打开 `public-main.sqlite` 扣掉公开段并定位行号。
 */
export async function scanWithOptionalPublicMainSession(params: {
  readonly roots: readonly string[];
  readonly cacheDir: string;
  readonly excludeFile: string;
  readonly hasQuoteHit: (checkText: (text: string) => OwnerQuoteCheckResult) => boolean;
  readonly openPublicMain: () => Promise<PublicMainSession | undefined>;
  readonly collectFindings: (checkText: (text: string) => OwnerQuoteCheckResult) => readonly string[];
}): Promise<readonly string[]> {
  const session = openOwnerQuoteCacheSession({
    roots: params.roots,
    cacheDir: params.cacheDir,
    excludeFile: params.excludeFile,
    days: DEFAULT_OWNER_QUOTE_DAYS,
  });
  let publicSession: PublicMainSession | undefined;
  try {
    if (!params.hasQuoteHit((t) => session.checkText(t))) return [];
    publicSession = await params.openPublicMain();
    const lookupPublicMain: PublicMainPostingLookup | undefined = publicSession?.lookupPostings;
    return params.collectFindings((text) => session.checkText(text, lookupPublicMain));
  } finally {
    publicSession?.close();
    session.close();
  }
}

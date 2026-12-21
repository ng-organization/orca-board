import { execFile } from "node:child_process";
import type { GitCommandOutcome, GitRunner } from "../adapters/project-resolver-git.ts";

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

interface MainAheadWatch {
  readonly id: string;
  readonly repoDir: string;
  readonly deployedDir: string;
  readonly remote: string;
  readonly branch: string;
  readonly ignorePatterns: readonly string[];
}

interface MainAheadNotice {
  readonly kind: "main_ahead";
  readonly dedupeKey: string;
  readonly watchId: string;
  readonly repoDir: string;
  readonly deployedDir: string;
  readonly aheadCount: number;
  readonly latestCommit: string;
  readonly headSha: string;
  readonly summary: string;
}

type GlobToken =
  | { readonly kind: "globstar_dir" }
  | { readonly kind: "globstar" }
  | { readonly kind: "star" }
  | { readonly kind: "qmark" }
  | { readonly kind: "lit"; readonly char: string };

function normalizeGlobPath(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
}

function tokenizeGlob(pattern: string): readonly GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      tokens.push({ kind: "globstar_dir" });
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      tokens.push({ kind: "globstar" });
      i += 2;
      continue;
    }
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      if (tokens[tokens.length - 1]?.kind !== "star") {
        tokens.push({ kind: "star" });
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
    } else {
      tokens.push({ kind: "lit", char: ch });
    }
    i += 1;
  }
  return tokens;
}

function canAdvanceDp(token: GlobToken, ch: string): boolean {
  switch (token.kind) {
    case "globstar":
    case "globstar_dir":
      return true;
    case "star":
    case "qmark":
      return ch !== "/";
    case "lit":
      return ch === token.char;
  }
}

function fillRowForToken(
  token: GlobToken,
  input: string,
  prev: Uint8Array,
  curr: Uint8Array,
): void {
  if (token.kind === "globstar" || token.kind === "star") {
    const allowSlash = token.kind === "globstar";
    curr[0] = prev[0] ?? 0;
    for (let j = 1; j <= input.length; j += 1) {
      const canExtend = allowSlash || input[j - 1] !== "/";
      const extended = canExtend && (curr[j - 1] ?? 0) === 1;
      curr[j] = (prev[j] ?? 0) === 1 || extended ? 1 : 0;
    }
    return;
  }
  curr[0] = 0;
  for (let j = 1; j <= input.length; j += 1) {
    const ch = input[j - 1] ?? "";
    curr[j] = (prev[j - 1] ?? 0) === 1 && canAdvanceDp(token, ch) ? 1 : 0;
  }
}

function finalizeGlobstarDirRow(prev: Uint8Array, curr: Uint8Array, input: string): void {
  curr[0] = prev[0] ?? 0;
  let active = prev[0] === 1;
  for (let j = 1; j <= input.length; j += 1) {
    const ch = input[j - 1] ?? "";
    const prevMatched = prev[j] === 1;
    curr[j] = prevMatched || (ch === "/" && active) ? 1 : 0;
    if (prevMatched && ch === "/") {
      active = true;
    }
  }
}

/**
 * Matches a POSIX-style file path against a glob pattern supporting `*`, `**`, and `?`.
 * Uses bounded DP over normalized tokens so adversarial patterns cannot trigger ReDoS.
 */
export function matchesGlobPattern(filePath: string, pattern: string): boolean {
  const input = normalizeGlobPath(filePath);
  const tokens = tokenizeGlob(normalizeGlobPath(pattern));
  let prev = new Uint8Array(input.length + 1);
  prev[0] = 1;

  for (const token of tokens) {
    const curr = new Uint8Array(input.length + 1);
    if (token.kind === "globstar_dir") {
      finalizeGlobstarDirRow(prev, curr, input);
    } else {
      fillRowForToken(token, input, prev, curr);
    }
    prev = curr;
  }
  return prev[input.length] === 1;
}

export function areAllChangedFilesIgnored(
  changedFiles: readonly string[],
  ignorePatterns: readonly string[],
): boolean {
  const files = changedFiles.map((file) => file.trim()).filter((file) => file.length > 0);
  if (files.length === 0) {
    return true;
  }
  if (ignorePatterns.length === 0) {
    return false;
  }
  return files.every((file) => ignorePatterns.some((pattern) => matchesGlobPattern(file, pattern)));
}

function defaultRunGit(cwd: string, args: readonly string[]): Promise<GitCommandOutcome> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES,
      },
      (err, stdout) => {
        if (err !== null) {
          resolve({ ok: false, kind: "transient", reason: err.message });
          return;
        }
        resolve({ ok: true, stdout });
      },
    );
  });
}

async function safeRunGit(
  runGit: GitRunner,
  cwd: string,
  args: readonly string[],
): Promise<GitCommandOutcome> {
  try {
    return await runGit(cwd, args);
  } catch (err: unknown) {
    return {
      ok: false,
      kind: "transient",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function resolveAheadRange(
  watch: MainAheadWatch,
  seenHeadByWatchId: Map<string, string>,
  runGit: GitRunner,
): Promise<{ readonly headSha: string; readonly usedSha: string; readonly aheadCount: number } | null> {
  const fetched = await safeRunGit(runGit, watch.repoDir, ["fetch", watch.remote, watch.branch]);
  if (!fetched.ok) return null;
  const headRes = await safeRunGit(runGit, watch.repoDir, ["rev-parse", `${watch.remote}/${watch.branch}`]);
  const usedRes = await safeRunGit(runGit, watch.deployedDir, ["rev-parse", "HEAD"]);
  if (!headRes.ok || !usedRes.ok) return null;
  const headSha = headRes.stdout.trim();
  const usedSha = usedRes.stdout.trim();
  if (headSha.length === 0 || usedSha.length === 0 || headSha === usedSha) return null;
  if (seenHeadByWatchId.get(watch.id) === headSha) return null;
  const countRes = await safeRunGit(runGit, watch.repoDir, ["rev-list", "--count", `${usedSha}..${headSha}`]);
  if (!countRes.ok) return null;
  const aheadCount = Number.parseInt(countRes.stdout.trim(), 10);
  if (!Number.isFinite(aheadCount) || aheadCount <= 0) return null;
  return { headSha, usedSha, aheadCount };
}

async function checkSingleWatch(
  watch: MainAheadWatch,
  seenHeadByWatchId: Map<string, string>,
  runGit: GitRunner,
): Promise<MainAheadNotice | null> {
  const rangeInfo = await resolveAheadRange(watch, seenHeadByWatchId, runGit);
  if (rangeInfo === null) return null;
  const { headSha, usedSha, aheadCount } = rangeInfo;
  const diffRes = await safeRunGit(runGit, watch.repoDir, ["diff", "--name-only", `${usedSha}...${headSha}`]);
  if (!diffRes.ok) return null;
  const changedFiles = diffRes.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  seenHeadByWatchId.set(watch.id, headSha);
  if (areAllChangedFilesIgnored(changedFiles, watch.ignorePatterns)) return null;
  const logRes = await safeRunGit(runGit, watch.repoDir, ["log", "-1", "--oneline", `${usedSha}..${headSha}`]);
  const latestCommit = logRes.ok && logRes.stdout.trim().length > 0 ? logRes.stdout.trim().split(/\r?\n/u)[0] ?? headSha : headSha;
  return {
    kind: "main_ahead",
    dedupeKey: `main-ahead:${watch.id}:${headSha}`,
    watchId: watch.id,
    repoDir: watch.repoDir,
    deployedDir: watch.deployedDir,
    aheadCount,
    latestCommit,
    headSha,
    summary: `${watch.remote}/${watch.branch} is ${String(aheadCount)} commit(s) ahead of deployed HEAD: ${latestCommit}`,
  };
}

interface CheckMainAheadWatchesInput {
  readonly watches: readonly MainAheadWatch[];
  readonly seenHeadByWatchId: Map<string, string>;
  readonly runGit?: GitRunner;
}

export async function checkMainAheadWatches(
  input: CheckMainAheadWatchesInput,
): Promise<readonly MainAheadNotice[]> {
  const runGit = input.runGit ?? defaultRunGit;
  const notices: MainAheadNotice[] = [];
  for (const watch of input.watches) {
    const notice = await checkSingleWatch(watch, input.seenHeadByWatchId, runGit);
    if (notice !== null) {
      notices.push(notice);
    }
  }
  return notices;
}

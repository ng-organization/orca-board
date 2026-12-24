import { statSync } from "node:fs";
import { detectBinaryBytes, isValidUtf8Bytes } from "../shared/binary-text.ts";
import { isIgnorableFsProbeError } from "../shared/types.ts";
import {
  captureReadOnlyGitBuffer,
  captureReadOnlyGitText,
  formatGitFailure,
  verifyGitBinary,
} from "../git/git-command.ts";
import { askRemoteHistory, findPublishedBoundary } from "../remote-history/git-remote-history.ts";

export interface GitRemoteEntry {
  readonly name: string;
  readonly url: string;
}

export type ListGitRemotesResult =
  | { readonly ok: true; readonly inRepo: boolean; readonly remotes: readonly GitRemoteEntry[] }
  | { readonly ok: false; readonly message: string };

export type ResolveRemoteMainTreeResult =
  | { readonly kind: "found"; readonly treeSha: string }
  | { readonly kind: "none" }
  | { readonly kind: "error"; readonly message: string };

export interface GitTextBlobContent {
  readonly blobSha: string;
  readonly text: string | null;
}

const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/u;
const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu;
const GIT_REPO_OVERRIDE_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];
const CAT_FILE_BATCH_CHUNK_SIZE = 500;

export function isValidRemoteName(remoteName: string): boolean {
  if (!SAFE_REMOTE_NAME_RE.test(remoteName)) return false;
  return remoteName !== "." && remoteName !== ".." && !remoteName.includes("..");
}

/**
 * Removes repository-targeting git environment variables so `-C` / `cwd`
 * inspects the intended repository rather than an inherited hook environment.
 */
export function stripGitRepoOverrideEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = { ...env };
  for (const key of GIT_REPO_OVERRIDE_ENV_VARS) {
    Reflect.deleteProperty(cleaned, key);
  }
  return cleaned;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch (err: unknown) {
    if (isIgnorableFsProbeError(err)) return false;
    throw err;
  }
}

async function isGitRepositoryDir(
  gitBin: string,
  repoDir: string,
  gitEnv: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  if (!isExistingDirectory(repoDir)) return false;
  const res = await captureReadOnlyGitText(gitBin, ["rev-parse", "--git-dir"], repoDir, gitEnv);
  return res.exitCode === 0;
}

function parseRemoteUrlConfigNull(raw: string): readonly GitRemoteEntry[] {
  const remotes: GitRemoteEntry[] = [];
  for (const entry of raw.split("\0")) {
    if (entry.length === 0) continue;
    const nl = entry.indexOf("\n");
    if (nl === -1) continue;
    const key = entry.slice(0, nl);
    const url = entry.slice(nl + 1).trim();
    if (!key.startsWith("remote.") || !key.endsWith(".url") || url.length === 0) continue;
    const name = key.slice("remote.".length, -".url".length);
    if (name.length > 0) remotes.push({ name, url });
  }
  return remotes;
}

/**
 * Lists configured git remotes and their URLs in `repoDir`.
 * Returns `inRepo: false` when `repoDir` is missing or not inside a git repo.
 */
export async function listGitRemotes(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<ListGitRemotesResult> {
  const gitEnv = stripGitRepoOverrideEnv(params.env);
  if (!isExistingDirectory(params.repoDir)) {
    return { ok: true, inRepo: false, remotes: [] };
  }
  const gitErr = await verifyGitBinary(params.gitBin, params.repoDir, gitEnv);
  if (gitErr !== null) return { ok: false, message: gitErr };
  if (!(await isGitRepositoryDir(params.gitBin, params.repoDir, gitEnv))) {
    return { ok: true, inRepo: false, remotes: [] };
  }
  const cfgRes = await captureReadOnlyGitText(
    params.gitBin,
    ["config", "--get-regexp", "--null", "^remote\\..*\\.url$"],
    params.repoDir,
    gitEnv,
  );
  if (cfgRes.exitCode === 1) return { ok: true, inRepo: true, remotes: [] };
  if (cfgRes.exitCode !== 0) {
    return { ok: false, message: formatGitFailure("git config --get-regexp", cfgRes.exitCode, cfgRes.stderr) };
  }
  return { ok: true, inRepo: true, remotes: parseRemoteUrlConfigNull(cfgRes.stdout) };
}

async function hasConfiguredRemoteUrl(
  gitBin: string,
  repoDir: string,
  remoteName: string,
  gitEnv: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const urlRes = await captureReadOnlyGitText(
    gitBin,
    ["config", "--get", `remote.${remoteName}.url`],
    repoDir,
    gitEnv,
  );
  if (urlRes.exitCode === 0 && urlRes.stdout.trim().length > 0) return true;
  const pushRes = await captureReadOnlyGitText(
    gitBin,
    ["config", "--get", `remote.${remoteName}.pushurl`],
    repoDir,
    gitEnv,
  );
  return pushRes.exitCode === 0 && pushRes.stdout.trim().length > 0;
}

async function isPublishedAt(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly remoteName: string;
  readonly pushUrl: string;
  readonly commitSha: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<boolean> {
  const ctx = { gitBin: params.gitBin, cwd: params.repoDir, env: params.env };
  const history = await askRemoteHistory({ ctx, remoteName: params.remoteName, pushUrl: params.pushUrl });
  if (history.kind !== "known") return false;
  const boundary = await findPublishedBoundary(ctx, params.commitSha, history.commits);
  return boundary?.includes(params.commitSha) ?? false;
}

/** What the last resolution of a main tree started from; the tree alone does not say which history leads to it. */
export interface ResolvedMain {
  readonly commitSha: string;
  readonly remoteName: string;
  readonly pushUrl: string | undefined;
}

const resolvedMains = new Map<string, ResolvedMain>();

export function findResolvedMain(repoDir: string, treeSha: string): ResolvedMain | undefined {
  return resolvedMains.get(`${repoDir}\0${treeSha}`);
}

/**
 * Resolves the root tree SHA of `refs/remotes/<remoteName>/main` in `repoDir`.
 * Returns `kind: "none"` when `repoDir` is not a git repo, `remoteName` is not
 * a configured remote, or `refs/remotes/<remoteName>/main` does not exist.
 * With `pushUrl` (the URL git is pushing to) the local ref alone is not trusted:
 * unless that URL confirms it has the commit, the result is `kind: "none"` too.
 */
export async function resolveRemoteMainTree(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly remoteName: string;
  readonly pushUrl?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<ResolveRemoteMainTreeResult> {
  if (!isValidRemoteName(params.remoteName)) return { kind: "none" };
  if (!isExistingDirectory(params.repoDir)) return { kind: "none" };
  const gitEnv = stripGitRepoOverrideEnv(params.env);
  const gitErr = await verifyGitBinary(params.gitBin, params.repoDir, gitEnv);
  if (gitErr !== null) return { kind: "error", message: gitErr };
  if (!(await isGitRepositoryDir(params.gitBin, params.repoDir, gitEnv))) {
    return { kind: "none" };
  }
  if (!(await hasConfiguredRemoteUrl(params.gitBin, params.repoDir, params.remoteName, gitEnv))) {
    return { kind: "none" };
  }
  const commitRes = await captureReadOnlyGitText(
    params.gitBin,
    ["rev-parse", "--verify", "--quiet", `refs/remotes/${params.remoteName}/main^{commit}`],
    params.repoDir,
    gitEnv,
  );
  const commitSha = commitRes.stdout.trim();
  if (commitRes.exitCode !== 0 || !HEX_SHA_RE.test(commitSha)) {
    return { kind: "none" };
  }
  if (
    params.pushUrl !== undefined &&
    !(await isPublishedAt({ ...params, env: gitEnv, pushUrl: params.pushUrl, commitSha }))
  ) {
    return { kind: "none" };
  }
  const treeRes = await captureReadOnlyGitText(
    params.gitBin,
    ["rev-parse", "--verify", "--quiet", `${commitSha}^{tree}`],
    params.repoDir,
    gitEnv,
  );
  const treeSha = treeRes.stdout.trim();
  if (treeRes.exitCode !== 0 || !HEX_SHA_RE.test(treeSha)) {
    return { kind: "error", message: formatGitFailure("git rev-parse tree", treeRes.exitCode, treeRes.stderr) };
  }
  resolvedMains.set(`${params.repoDir}\0${treeSha}`, { commitSha, remoteName: params.remoteName, pushUrl: params.pushUrl });
  return { kind: "found", treeSha };
}

function parseLsTreeLongBlobShas(stdout: string): readonly string[] {
  const seen = new Set<string>();
  const shas: string[] = [];
  for (const entry of stdout.split("\0")) {
    const tabIdx = entry.indexOf("\t");
    if (entry.length === 0 || tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/u);
    const mode = meta[0] ?? "";
    const type = meta[1] ?? "";
    const sha = meta[2] ?? "";
    const rawSize = meta[3] ?? "";
    if (type !== "blob" || mode === "120000" || !HEX_SHA_RE.test(sha) || rawSize === "0") {
      continue;
    }
    if (seen.has(sha)) continue;
    seen.add(sha);
    shas.push(sha);
  }
  return shas;
}

/**
 * Lists unique non-empty non-symlink tracked blob SHAs in a git tree without
 * retaining file paths.
 */
export async function listTreeTrackedBlobs(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly treeSha: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{ readonly ok: true; readonly blobShas: readonly string[] } | { readonly ok: false; readonly message: string }> {
  const gitEnv = stripGitRepoOverrideEnv(params.env);
  const res = await captureReadOnlyGitText(
    params.gitBin,
    ["ls-tree", "-r", "-l", "-z", params.treeSha],
    params.repoDir,
    gitEnv,
  );
  if (res.exitCode !== 0) {
    return { ok: false, message: formatGitFailure("git ls-tree", res.exitCode, res.stderr) };
  }
  return { ok: true, blobShas: parseLsTreeLongBlobShas(res.stdout) };
}

function decodeTextBlobOrNull(bytes: Buffer): string | null {
  if (bytes.length === 0 || detectBinaryBytes(bytes) || !isValidUtf8Bytes(bytes)) {
    return null;
  }
  return bytes.toString("utf8");
}

function parseCatFileBatchOutput(
  stdout: Buffer,
  out: GitTextBlobContent[],
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  let offset = 0;
  while (offset < stdout.length) {
    const nl = stdout.indexOf(0x0a, offset);
    if (nl === -1) {
      return { ok: false, message: "git cat-file --batch returned truncated header" };
    }
    const header = stdout.subarray(offset, nl).toString("utf8");
    const parts = header.split(" ");
    const blobSha = parts[0] ?? "";
    const kind = parts[1] ?? "";
    if (kind === "missing") {
      return { ok: false, message: `git cat-file --batch missing blob ${blobSha}` };
    }
    const size = Number.parseInt(parts[2] ?? "", 10);
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + size;
    if (!Number.isSafeInteger(size) || size < 0 || bodyEnd > stdout.length) {
      return { ok: false, message: "git cat-file --batch returned invalid object size" };
    }
    const body = stdout.subarray(bodyStart, bodyEnd);
    out.push({ blobSha, text: kind === "blob" ? decodeTextBlobOrNull(body) : null });
    offset = bodyEnd + 1;
  }
  return { ok: true };
}

/**
 * Reads the requested git blob objects via `git cat-file --batch`, decoding
 * valid NUL-free UTF-8 text blobs and marking binary blobs with `text: null`.
 */
export async function readGitBlobsBatch(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly blobShas: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{ readonly ok: true; readonly blobs: readonly GitTextBlobContent[] } | { readonly ok: false; readonly message: string }> {
  if (params.blobShas.length === 0) return { ok: true, blobs: [] };
  const gitEnv = stripGitRepoOverrideEnv(params.env);
  const out: GitTextBlobContent[] = [];
  for (let i = 0; i < params.blobShas.length; i += CAT_FILE_BATCH_CHUNK_SIZE) {
    const chunk = params.blobShas.slice(i, i + CAT_FILE_BATCH_CHUNK_SIZE);
    const res = await captureReadOnlyGitBuffer(
      params.gitBin,
      ["cat-file", "--batch"],
      params.repoDir,
      gitEnv,
      { stdin: `${chunk.join("\n")}\n` },
    );
    if (res.exitCode !== 0) {
      return { ok: false, message: formatGitFailure("git cat-file --batch", res.exitCode, res.stderr) };
    }
    const parsed = parseCatFileBatchOutput(res.stdout, out);
    if (!parsed.ok) return parsed;
  }
  return { ok: true, blobs: out };
}

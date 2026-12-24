import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { captureReadOnlyGitBuffer, captureReadOnlyGitText } from "../git/git-command.ts";
import {
  findResolvedPushUrl, listTreeTrackedBlobs, readGitBlobsBatch, stripGitRepoOverrideEnv,
} from "../leak-guard/git-public-main.ts";
import { runRemoteQuery } from "../remote-history/git-remote-query.ts";
import { DEFAULT_OWNER_QUOTE_SHINGLE_K } from "../leak-guard/owner-quote-matcher.ts";
import type { PublicMainPosting, PublicMainPostingLookup } from "../leak-guard/public-main-mask.ts";
import {
  PUBLIC_MAIN_DB_FILENAME,
  PUBLIC_MAIN_PASS_BOTH,
  PUBLIC_MAIN_PASS_PROSE,
  PUBLIC_MAIN_PASS_RAW,
  PUBLIC_MAIN_RESET_LOCK,
  findTreeIdByDigest,
  inspectPublicMainDbReadOnly,
  keyedObjectDigest,
  loadExistingBlobMap,
  loadTreeBlobIds,
  persistPublicMainTreeInTx,
  readPublicMainMetaState,
  validateAndRepairPublicMainDbInTx,
  type PreparedBlobHashStream,
  type PreparedBlobIndex,
  type PublicMainMetaState,
} from "../leak-guard/public-main-store.ts";
import { listPathSetCommits, loadPathSet, savePathSet } from "../leak-guard/public-main-schema.ts";
import { buildShingleKey, stripCodeForProse, tokenizeMixedUnits, type QuoteToken } from "../shared/owner-quote-tokens.ts";
import {
  areTokenStreamsEqual,
  bloomMayContainHash,
  hashShingleToInt64,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import { openOrResetSqliteDb } from "../shared/sqlite-wal-open.ts";
import {
  DEFAULT_CACHE_BUSY_TIMEOUT_MS,
  OwnerQuoteCacheError,
  ensureCacheDirWritable,
} from "../shared/sqlite-cache-error.ts";

export interface OpenPublicMainSessionOptions {
  readonly cacheDir: string;
  readonly treeSha: string;
  readonly gitBin: string;
  readonly repoDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly shingleK?: number;
  readonly busyTimeoutMs?: number;
}

export interface PublicMainSession {
  readonly lookupPostings: PublicMainPostingLookup;
  readonly close: () => void;
}

function hashTokenStream(
  tokens: readonly QuoteToken[],
  seed: ShingleHashSeed,
  shingleK: number,
): readonly bigint[] {
  if (tokens.length < shingleK) return [];
  const lastStart = tokens.length - shingleK;
  const hashes: bigint[] = [];
  for (let pos = 0; pos <= lastStart; pos += 1) {
    hashes.push(hashShingleToInt64(buildShingleKey(tokens, pos, shingleK), seed));
  }
  return hashes;
}

function tokenizeBlobForIndex(
  blobSha: string,
  text: string | null,
  seed: ShingleHashSeed,
  shingleK: number,
): PreparedBlobIndex {
  if (text === null) return { blobSha, indexed: 0, streams: [] };
  const rawTokens = tokenizeMixedUnits(text);
  const proseTokens = tokenizeMixedUnits(stripCodeForProse(text));
  if (rawTokens.length < shingleK && proseTokens.length < shingleK) {
    return { blobSha, indexed: 0, streams: [] };
  }
  if (areTokenStreamsEqual(proseTokens, rawTokens)) {
    return {
      blobSha,
      indexed: 1,
      streams: [{ pass: PUBLIC_MAIN_PASS_BOTH, hashes: hashTokenStream(rawTokens, seed, shingleK) }],
    };
  }
  const streams: PreparedBlobHashStream[] = [];
  const proseHashes = hashTokenStream(proseTokens, seed, shingleK);
  if (proseHashes.length > 0) streams.push({ pass: PUBLIC_MAIN_PASS_PROSE, hashes: proseHashes });
  const rawHashes = hashTokenStream(rawTokens, seed, shingleK);
  if (rawHashes.length > 0) streams.push({ pass: PUBLIC_MAIN_PASS_RAW, hashes: rawHashes });
  return { blobSha, indexed: streams.length > 0 ? 1 : 0, streams };
}

async function indexMissingBlobsAndPersistTree(params: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly meta: PublicMainMetaState;
  readonly options: OpenPublicMainSessionOptions;
  readonly allBlobShas: readonly string[];
  readonly shingleK: number;
}): Promise<{ readonly kind: "ok"; readonly treeId: number; readonly meta: PublicMainMetaState } | { readonly kind: "retry"; readonly meta: PublicMainMetaState }> {
  const { db, dbPath, meta, options, allBlobShas, shingleK } = params;
  const existingBlobs = loadExistingBlobMap(db);
  const missingShas = allBlobShas.filter(
    (sha) => !existingBlobs.has(keyedObjectDigest(meta.hashKey, "blob:", sha).toString("hex")),
  );
  const readRes = await readGitBlobsBatch({
    gitBin: options.gitBin,
    repoDir: options.repoDir,
    blobShas: missingShas,
    env: options.env,
  });
  if (!readRes.ok) throw new OwnerQuoteCacheError("cache_io_error");

  const prepareForSeed = (seed: ShingleHashSeed): readonly PreparedBlobIndex[] =>
    readRes.blobs.map((b) => tokenizeBlobForIndex(b.blobSha, b.text, seed, shingleK));
  const persisted = persistPublicMainTreeInTx({
    db,
    dbPath,
    treeSha: options.treeSha,
    allBlobShas,
    coveredAllBlobs: missingShas.length === allBlobShas.length,
    prepareForSeed,
    initialHashKey: meta.hashKey,
    initialPrepared: prepareForSeed(meta.seed),
  });
  return persisted.kind === "ok"
    ? persisted
    : { kind: "retry", meta: persisted.meta };
}

async function ensureTreeIndexed(params: {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly initialMeta: PublicMainMetaState;
  readonly options: OpenPublicMainSessionOptions;
  readonly shingleK: number;
}): Promise<{ readonly activeBlobIds: Set<number>; readonly meta: PublicMainMetaState }> {
  const { db, dbPath, initialMeta, options, shingleK } = params;
  const cachedTreeId = findTreeIdByDigest(db, keyedObjectDigest(initialMeta.hashKey, "tree:", options.treeSha));
  if (cachedTreeId !== null) {
    const freshMeta = readPublicMainMetaState(db) ?? initialMeta;
    return { activeBlobIds: loadTreeBlobIds(db, cachedTreeId), meta: freshMeta };
  }

  const listed = await listTreeTrackedBlobs({
    gitBin: options.gitBin,
    repoDir: options.repoDir,
    treeSha: options.treeSha,
    env: options.env,
  });
  if (!listed.ok) throw new OwnerQuoteCacheError("cache_io_error");

  let currentMeta = initialMeta;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await indexMissingBlobsAndPersistTree({
      db,
      dbPath,
      meta: currentMeta,
      options,
      allBlobShas: listed.blobShas,
      shingleK,
    });
    if (outcome.kind === "ok") {
      return { activeBlobIds: loadTreeBlobIds(db, outcome.treeId), meta: outcome.meta };
    }
    currentMeta = outcome.meta;
  }
  throw new OwnerQuoteCacheError("cache_io_error");
}

function createPublicMainLookup(
  db: DatabaseSync,
  activeBlobIds: ReadonlySet<number>,
  meta: PublicMainMetaState,
): PublicMainPostingLookup {
  if (activeBlobIds.size === 0) return () => undefined;
  const stmtSelect = db.prepare("SELECT pass, blob_id, pos FROM postings WHERE hash = ?");
  return (shingleKey: string, pass: "prose" | "raw" = "raw"): readonly PublicMainPosting[] | undefined => {
    const hash = hashShingleToInt64(shingleKey, meta.seed);
    if (meta.bloom !== null && !bloomMayContainHash(meta.bloom, hash)) {
      return undefined;
    }
    const rows = stmtSelect.all(hash);
    if (rows.length === 0) return undefined;
    const out: PublicMainPosting[] = [];
    for (const row of rows) {
      const rowPass = row["pass"];
      const blobId = row["blob_id"];
      const pos = row["pos"];
      if (typeof rowPass !== "number" || typeof blobId !== "number" || typeof pos !== "number") continue;
      if (!activeBlobIds.has(blobId)) continue;
      if (pass === "raw" && rowPass === PUBLIC_MAIN_PASS_PROSE) continue;
      out.push({ blobId: blobId * 4 + rowPass, pos });
    }
    return out.length > 0 ? out : undefined;
  };
}

interface GitContext {
  readonly gitBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Upper bound for asking the remote where its main is. */
const ASK_MAIN_TIMEOUT_MS = 15_000;
const COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/**
 * The commit the push URL says its `main` is at right now, or null. The local
 * tracking ref is never used, and a clone without the whole history gets none.
 * Only a push has a push URL, so `gh` and the manual pre-check release no paths.
 */
async function askPublishedMain(ctx: GitContext, treeSha: string): Promise<string | null> {
  const url = findResolvedPushUrl(ctx.cwd, treeSha);
  if (url === undefined) return null;
  const shallow = await captureReadOnlyGitText(ctx.gitBin, ["rev-parse", "--is-shallow-repository"], ctx.cwd, ctx.env);
  if (shallow.stdout.trim() !== "false") return null;
  const base = { ...ctx, deadline: AbortSignal.timeout(ASK_MAIN_TIMEOUT_MS) };
  const resolved = await runRemoteQuery({ ...base, query: { kind: "resolve-url", url } });
  if (resolved.exitCode !== 0 || resolved.stdout.replace(/\r?\n$/u, "") !== url) return null;
  const refs = await runRemoteQuery({ ...base, query: { kind: "list-refs", url } });
  if (refs.exitCode !== 0) return null;
  const sha = refs.stdout.split(/\r?\n/u).map((line) => line.split("\t")).find(([, ref]) => ref === "refs/heads/main")?.[0];
  return sha !== undefined && COMMIT_SHA_RE.test(sha) ? sha : null;
}

async function findCachedAncestor(ctx: GitContext, commits: readonly string[], head: string): Promise<string | null> {
  for (const commit of commits) {
    const ahead = await captureReadOnlyGitText(ctx.gitBin, ["rev-list", "-n", "1", commit, `^${head}`, "--"], ctx.cwd, ctx.env);
    if (ahead.exitCode === 0 && ahead.stdout.trim().length === 0) return commit;
  }
  return null;
}

/** Every path any commit in `range` added, changed or removed against its first parent; null if git fails. */
async function readHistoryPaths(ctx: GitContext, range: readonly string[]): Promise<readonly string[] | null> {
  const res = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    ["log", "--root", "--diff-merges=first-parent", "--no-renames", "--no-relative", "--no-show-signature",
      "--name-only", "-z", "--format=", ...range, "--"],
    ctx.cwd,
    ctx.env,
  );
  if (res.exitCode !== 0) return null;
  return res.stdout.toString("utf8").split("\0").map((name) => name.replace(/^\n+/u, "")).filter((name) => name.length > 0);
}

/** Recognises complete paths from the confirmed main history; undefined keeps every path blocked. */
async function openPublicPathCheck(
  db: DatabaseSync, meta: PublicMainMetaState, options: OpenPublicMainSessionOptions,
): Promise<((path: string) => boolean) | undefined> {
  const ctx = { gitBin: options.gitBin, cwd: options.repoDir, env: stripGitRepoOverrideEnv(options.env) };
  const head = await askPublishedMain(ctx, options.treeSha);
  if (head === null) return undefined;
  const digestOf = (path: string): string => keyedObjectDigest(meta.hashKey, "path:", path).toString("hex");
  const cachedCommits = listPathSetCommits(db);
  let digests = loadPathSet(db, head);
  if (digests.size === 0) {
    const base = await findCachedAncestor(ctx, cachedCommits, head);
    const added = await readHistoryPaths(ctx, base === null ? [head] : [head, `^${base}`]);
    if (added === null) return undefined;
    digests = new Set([...(base === null ? [] : loadPathSet(db, base)), ...added.map(digestOf)]);
    savePathSet(db, head, digests);
  }
  return (path) => digests.has(digestOf(path));
}

/**
 * Opens the hash-only `public-main.sqlite` cache, incrementally indexes any
 * unseen tracked text blobs for `options.treeSha`, and returns a synchronous
 * posting lookup scoped to that tree's tracked blobs.
 */
export async function openPublicMainSessionForTree(
  options: OpenPublicMainSessionOptions,
): Promise<PublicMainSession> {
  const shingleK = options.shingleK ?? DEFAULT_OWNER_QUOTE_SHINGLE_K;
  ensureCacheDirWritable(options.cacheDir);
  const dbPath = join(options.cacheDir, PUBLIC_MAIN_DB_FILENAME);
  const opened = openOrResetSqliteDb({
    dbPath,
    lockFileName: PUBLIC_MAIN_RESET_LOCK,
    busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_CACHE_BUSY_TIMEOUT_MS,
    inspectReadOnly: inspectPublicMainDbReadOnly,
    validateInTx: validateAndRepairPublicMainDbInTx,
  });
  try {
    const { activeBlobIds, meta } = await ensureTreeIndexed({
      db: opened.db,
      dbPath: opened.dbPath,
      initialMeta: opened.state,
      options,
      shingleK,
    });
    const isPublicPath = await openPublicPathCheck(opened.db, meta, options);
    const lookupPostings: PublicMainPostingLookup = Object.assign(
      createPublicMainLookup(opened.db, activeBlobIds, meta),
      isPublicPath === undefined ? {} : { isPublicPath },
    );
    return {
      lookupPostings,
      close: () => {
        opened.db.close();
      },
    };
  } catch (err: unknown) {
    opened.db.close();
    throw err;
  }
}

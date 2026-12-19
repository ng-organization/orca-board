import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { listTreeTrackedBlobs, readGitBlobsBatch } from "../leak-guard/git-public-main.ts";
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
    const lookupPostings = createPublicMainLookup(opened.db, activeBlobIds, meta);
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

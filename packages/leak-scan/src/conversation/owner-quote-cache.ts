import { performance } from "node:perf_hooks";
import { resolveRemoteMainTree } from "../leak-guard/git-public-main.ts";
import {
  DEFAULT_OWNER_QUOTE_SHINGLE_K,
  inspectTextWithPostingLookup,
  type OwnerQuoteCheckResult,
} from "../leak-guard/owner-quote-matcher.ts";
import type { PublicMainPostingLookup } from "../leak-guard/public-main-mask.ts";
import { loadOwnerQuoteExcludeList } from "./exclude-list.ts";
import { openPublicMainSessionForTree, type PublicMainSession } from "./public-main-cache.ts";
import { QuoteCacheStore, OwnerQuoteCacheError, type OpenQuoteCacheOptions } from "./quote-cache-store.ts";
import { syncStoreWithRoots } from "./quote-cache-sync.ts";
import { hashShingleToInt64 } from "../shared/shingle-hash.ts";

export const DEFAULT_OWNER_QUOTE_DAYS = 14;
const DAY_MS = 86_400_000;

export interface UpdateOwnerQuoteCacheOptions extends OpenQuoteCacheOptions {
  readonly roots: readonly string[];
  readonly cacheDir: string;
  readonly excludeFile?: string;
}

export interface OwnerQuoteCacheUpdateResult {
  readonly files: number;
  readonly bytesRead: number;
  readonly ms: number;
}

export interface OpenOwnerQuoteCacheSessionOptions extends UpdateOwnerQuoteCacheOptions {
  readonly days?: number;
  readonly nowMs?: number;
  readonly proseThresholdUnits?: number;
  readonly unstrippedThresholdUnits?: number;
  readonly shingleK?: number;
  readonly maxGapTokens?: number;
}

export interface OwnerQuoteCacheSession {
  readonly files: number;
  readonly bytesRead: number;
  readonly checkText: (
    text: string,
    lookupPublicMainPostings?: PublicMainPostingLookup,
  ) => OwnerQuoteCheckResult;
  readonly close: () => void;
}

export interface CheckOwnerQuoteCacheOptions extends OpenOwnerQuoteCacheSessionOptions {
  readonly text: string;
  readonly lookupPublicMainPostings?: PublicMainPostingLookup;
  readonly publicMainThresholdUnits?: number;
}

export interface OwnerQuoteCacheCheckResult {
  readonly matched: boolean;
  readonly mode: "prose" | "unstripped" | null;
  readonly scoreUnits: number;
  readonly proseScoreUnits: number;
  readonly unstrippedScoreUnits: number;
  readonly files: number;
  readonly bytesRead: number;
  readonly ms: number;
}

function roundMs(durationMs: number): number {
  return Math.round(durationMs * 1000) / 1000;
}

function resolveCutoffMs(days: number | undefined, nowMs: number | undefined): number {
  const effectiveDays = days ?? DEFAULT_OWNER_QUOTE_DAYS;
  if (!Number.isSafeInteger(effectiveDays) || effectiveDays < 1) {
    throw new OwnerQuoteCacheError("invalid_options");
  }
  const effectiveNow = nowMs ?? Date.now();
  if (!Number.isFinite(effectiveNow)) {
    throw new OwnerQuoteCacheError("invalid_options");
  }
  return Math.trunc(effectiveNow) - effectiveDays * DAY_MS;
}

function openSyncedStore(
  options: UpdateOwnerQuoteCacheOptions,
  shingleK: number,
): { readonly store: QuoteCacheStore; readonly files: number; readonly bytesRead: number } {
  const excludeList = loadOwnerQuoteExcludeList(options.excludeFile);
  const store = QuoteCacheStore.open(
    options.cacheDir,
    options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : undefined,
  );
  try {
    const { files, bytesRead } = syncStoreWithRoots(store, options.roots, shingleK, { excludeList });
    return { store, files, bytesRead };
  } catch (err: unknown) {
    store.close();
    throw err;
  }
}

/**
 * Incrementally updates the local hash-only owner-quote cache from all
 * Claude Code and agy transcripts under `options.roots`.
 */
export function updateOwnerQuoteCache(
  options: UpdateOwnerQuoteCacheOptions,
): OwnerQuoteCacheUpdateResult {
  const t0 = performance.now();
  const { store, files, bytesRead } = openSyncedStore(options, DEFAULT_OWNER_QUOTE_SHINGLE_K);
  try {
    return { files, bytesRead, ms: roundMs(performance.now() - t0) };
  } finally {
    store.close();
  }
}

/**
 * Opens and incrementally syncs the owner-quote cache once, returning a
 * reusable query session so callers checking multiple commits or parts avoid
 * re-opening SQLite and re-scanning transcripts per item.
 */
export function openOwnerQuoteCacheSession(
  options: OpenOwnerQuoteCacheSessionOptions,
): OwnerQuoteCacheSession {
  const shingleK = options.shingleK ?? DEFAULT_OWNER_QUOTE_SHINGLE_K;
  const cutoffMs = resolveCutoffMs(options.days, options.nowMs);
  const { store, files, bytesRead } = openSyncedStore(options, shingleK);
  try {
    store.refreshReadState();
    const checkText = (
      text: string,
      lookupPublicMainPostings?: PublicMainPostingLookup,
    ): OwnerQuoteCheckResult =>
      inspectTextWithPostingLookup({
        text,
        shingleK,
        ...(lookupPublicMainPostings !== undefined ? { lookupPublicMainPostings } : {}),
        ...(options.proseThresholdUnits !== undefined
          ? { proseThresholdUnits: options.proseThresholdUnits }
          : {}),
        ...(options.unstrippedThresholdUnits !== undefined
          ? { unstrippedThresholdUnits: options.unstrippedThresholdUnits }
          : {}),
        ...(options.maxGapTokens !== undefined ? { maxGapTokens: options.maxGapTokens } : {}),
        lookupPostings: (key, pass) =>
          store.queryPostings(hashShingleToInt64(key, store.seed), pass, cutoffMs),
      });
    return {
      files,
      bytesRead,
      checkText,
      close: () => {
        store.close();
      },
    };
  } catch (err: unknown) {
    store.close();
    throw err;
  }
}

export interface PublicMainCheckTarget {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly remoteName: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface CheckOwnerQuoteAndPublicMainOptions extends CheckOwnerQuoteCacheOptions {
  readonly publicMain?: PublicMainCheckTarget;
}

function buildCheckResult(
  verdict: OwnerQuoteCheckResult,
  session: OwnerQuoteCacheSession,
  t0: number,
): OwnerQuoteCacheCheckResult {
  const scoreUnits =
    verdict.mode === "prose"
      ? verdict.proseScoreUnits
      : verdict.mode === "unstripped"
        ? verdict.unstrippedScoreUnits
        : Math.max(verdict.proseScoreUnits, verdict.unstrippedScoreUnits);
  return {
    matched: verdict.matched,
    mode: verdict.mode,
    scoreUnits,
    proseScoreUnits: verdict.proseScoreUnits,
    unstrippedScoreUnits: verdict.unstrippedScoreUnits,
    files: session.files,
    bytesRead: session.bytesRead,
    ms: roundMs(performance.now() - t0),
  };
}

/**
 * Incrementally updates the owner-quote cache and checks `options.text` for
 * substantial verbatim owner quotes via the shared two-pass matcher helper.
 */
export function checkTextAgainstOwnerQuoteCache(
  options: CheckOwnerQuoteCacheOptions,
): OwnerQuoteCacheCheckResult {
  const t0 = performance.now();
  const session = openOwnerQuoteCacheSession(options);
  try {
    const verdict = session.checkText(options.text, options.lookupPublicMainPostings);
    return buildCheckResult(verdict, session, t0);
  } finally {
    session.close();
  }
}

/**
 * Checks `options.text` against the owner-quote cache and, when matched and
 * `options.publicMain` is provided, subtracts verbatim spans from the target
 * repository's `refs/remotes/<remoteName>/main` hash index.
 */
export async function checkTextWithPublicMainCache(
  options: CheckOwnerQuoteAndPublicMainOptions,
): Promise<OwnerQuoteCacheCheckResult> {
  const t0 = performance.now();
  const session = openOwnerQuoteCacheSession(options);
  let publicSession: PublicMainSession | undefined;
  try {
    let verdict = session.checkText(options.text);
    if (verdict.matched && options.publicMain !== undefined) {
      const { gitBin, repoDir, remoteName, env } = options.publicMain;
      const tree = await resolveRemoteMainTree({ gitBin, repoDir, remoteName, env });
      if (tree.kind === "error") throw new OwnerQuoteCacheError("cache_io_error");
      if (tree.kind === "found") {
        publicSession = await openPublicMainSessionForTree({
          cacheDir: options.cacheDir,
          treeSha: tree.treeSha,
          gitBin,
          repoDir,
          env,
        });
        verdict = session.checkText(options.text, publicSession.lookupPostings);
      }
    }
    return buildCheckResult(verdict, session, t0);
  } finally {
    publicSession?.close();
    session.close();
  }
}

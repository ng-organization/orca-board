import { performance } from "node:perf_hooks";
import { resolveRemoteMainTree } from "../leak-guard/git-public-main.ts";
import {
  DEFAULT_OWNER_QUOTE_SHINGLE_K, inspectTextWithPostingLookup, type OwnerQuoteCheckResult,
} from "../leak-guard/owner-quote-matcher.ts";
import type { PublicMainPostingLookup } from "../leak-guard/public-main-mask.ts";
import { loadOwnerQuoteExcludeList } from "./exclude-list.ts";
import { openPublicMainSessionForTree, type PublicMainSession } from "./public-main-cache.ts";
import { QuoteCacheStore, OwnerQuoteCacheError, type OpenQuoteCacheOptions } from "./quote-cache-store.ts";
import { syncStoreWithRoots } from "./quote-cache-sync.ts";
import { openVerifiedPureHashSnapshot } from "./quote-snapshot.ts";
import { hashShingleToInt64 } from "../shared/shingle-hash.ts";

export const DEFAULT_SNAPSHOT_MAX_STALENESS_MS = 120_000;
const DEFAULT_SNAPSHOT_MAX_CLOCK_SKEW_MS = 60_000;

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
  readonly days?: number; readonly nowMs?: number; readonly proseThresholdUnits?: number;
  readonly unstrippedThresholdUnits?: number; readonly shingleK?: number; readonly maxGapTokens?: number;
}
export interface OwnerQuoteCacheSession {
  readonly files: number; readonly bytesRead: number;
  readonly checkText: (text: string, lookupPublicMainPostings?: PublicMainPostingLookup) => OwnerQuoteCheckResult;
  readonly close: () => void;
}
export interface CheckOwnerQuoteCacheOptions extends OpenOwnerQuoteCacheSessionOptions {
  readonly text: string; readonly lookupPublicMainPostings?: PublicMainPostingLookup; readonly publicMainThresholdUnits?: number;
}
export interface OwnerQuoteCacheCheckResult {
  readonly matched: boolean; readonly mode: "prose" | "unstripped" | null; readonly scoreUnits: number;
  readonly proseScoreUnits: number; readonly unstrippedScoreUnits: number;
  readonly files: number; readonly bytesRead: number; readonly ms: number;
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
  const checkText = (text: string, lookupPublicMainPostings?: PublicMainPostingLookup): OwnerQuoteCheckResult =>
    inspectTextWithPostingLookup({
      text, shingleK,
      ...(lookupPublicMainPostings !== undefined ? { lookupPublicMainPostings } : {}),
      ...(options.proseThresholdUnits !== undefined ? { proseThresholdUnits: options.proseThresholdUnits } : {}),
      ...(options.unstrippedThresholdUnits !== undefined ? { unstrippedThresholdUnits: options.unstrippedThresholdUnits } : {}),
      ...(options.maxGapTokens !== undefined ? { maxGapTokens: options.maxGapTokens } : {}),
      lookupPostings: (key, pass) => store.queryPostings(hashShingleToInt64(key, store.seed), pass, cutoffMs),
    });
  return { files, bytesRead, checkText, close: () => { store.close(); } };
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

export interface SnapshotHeartbeatFreshnessInput {
  readonly lastHubHeartbeatMs?: number | null | undefined;
  readonly nowMs: number;
  readonly maxStalenessMs: number;
  readonly maxClockSkewMs?: number;
}
export type SnapshotHeartbeatFreshnessResult =
  | { readonly fresh: true }
  | { readonly fresh: false; readonly reason: string };
export interface OpenDualOwnerQuoteSessionOptions {
  readonly localCacheDir: string;
  readonly localRoots: readonly string[];
  readonly excludeFile?: string;
  readonly remoteSnapshotPath: string;
  readonly expectedSnapshotSha256?: string;
  readonly lastHubHeartbeatMs?: number | null | undefined;
  readonly nowMs?: number;
  readonly maxStalenessMs?: number;
  readonly maxClockSkewMs?: number;
  readonly days?: number;
  readonly proseThresholdUnits?: number;
  readonly unstrippedThresholdUnits?: number;
  readonly shingleK?: number;
  readonly maxGapTokens?: number;
  readonly busyTimeoutMs?: number;
}
export interface DualOwnerQuoteSession extends OwnerQuoteCacheSession {
  readonly remoteSnapshotSha256: string;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Evaluates snapshot freshness strictly from the last hub heartbeat timestamp.
 */
export function checkSnapshotHeartbeatFreshness(
  input: SnapshotHeartbeatFreshnessInput,
): SnapshotHeartbeatFreshnessResult {
  const { lastHubHeartbeatMs, nowMs, maxStalenessMs } = input;
  const maxClockSkewMs = input.maxClockSkewMs ?? DEFAULT_SNAPSHOT_MAX_CLOCK_SKEW_MS;
  if (!isNonNegativeSafeInt(nowMs)) return { fresh: false, reason: "invalid_now_ms" };
  if (!isNonNegativeSafeInt(maxStalenessMs)) return { fresh: false, reason: "invalid_max_staleness_ms" };
  if (!isNonNegativeSafeInt(maxClockSkewMs)) return { fresh: false, reason: "invalid_max_clock_skew_ms" };
  if (!isNonNegativeSafeInt(lastHubHeartbeatMs)) return { fresh: false, reason: "hub_heartbeat_missing_or_invalid" };
  if (lastHubHeartbeatMs - nowMs > maxClockSkewMs) return { fresh: false, reason: "future_heartbeat" };
  return nowMs - lastHubHeartbeatMs > maxStalenessMs ? { fresh: false, reason: "hub_heartbeat_stale" } : { fresh: true };
}

function mergeQuoteVerdicts(local: OwnerQuoteCheckResult, remote: OwnerQuoteCheckResult): OwnerQuoteCheckResult {
  const matched = local.matched || remote.matched;
  const proseScoreUnits = Math.max(local.proseScoreUnits, remote.proseScoreUnits);
  const unstrippedScoreUnits = Math.max(local.unstrippedScoreUnits, remote.unstrippedScoreUnits);
  if (!matched) return { matched: false, mode: null, proseScoreUnits, unstrippedScoreUnits };
  const scoreOf = (v: OwnerQuoteCheckResult): number =>
    v.mode === "prose" ? v.proseScoreUnits : v.mode === "unstripped" ? v.unstrippedScoreUnits : Math.max(v.proseScoreUnits, v.unstrippedScoreUnits);
  const pick = local.matched && !remote.matched ? local : !local.matched && remote.matched ? remote : scoreOf(remote) > scoreOf(local) ? remote : local;
  return { matched: true, mode: pick.mode, proseScoreUnits, unstrippedScoreUnits };
}

/**
 * Opens local owner-quote cache alongside a verified read-only hub pure-hash snapshot.
 * Fails closed when heartbeat is stale/missing or snapshot verification fails.
 */
export function openDualOwnerQuoteSession(options: OpenDualOwnerQuoteSessionOptions): DualOwnerQuoteSession {
  const nowMs = options.nowMs ?? Date.now();
  const freshness = checkSnapshotHeartbeatFreshness({
    lastHubHeartbeatMs: options.lastHubHeartbeatMs,
    nowMs,
    maxStalenessMs: options.maxStalenessMs ?? DEFAULT_SNAPSHOT_MAX_STALENESS_MS,
    ...(options.maxClockSkewMs !== undefined ? { maxClockSkewMs: options.maxClockSkewMs } : {}),
  });
  if (!freshness.fresh) throw new OwnerQuoteCacheError("snapshot_stale", freshness.reason);
  const shingleK = options.shingleK ?? DEFAULT_OWNER_QUOTE_SHINGLE_K;
  const cutoffMs = resolveCutoffMs(options.days, nowMs);
  const matcherOpts = {
    ...(options.proseThresholdUnits !== undefined ? { proseThresholdUnits: options.proseThresholdUnits } : {}),
    ...(options.unstrippedThresholdUnits !== undefined ? { unstrippedThresholdUnits: options.unstrippedThresholdUnits } : {}),
    ...(options.maxGapTokens !== undefined ? { maxGapTokens: options.maxGapTokens } : {}),
  };
  const remoteSnapshot = openVerifiedPureHashSnapshot(options.remoteSnapshotPath, options.expectedSnapshotSha256);
  let localSession: OwnerQuoteCacheSession;
  try {
    localSession = openOwnerQuoteCacheSession({
      cacheDir: options.localCacheDir,
      roots: options.localRoots,
      nowMs,
      shingleK,
      ...matcherOpts,
      ...(options.excludeFile !== undefined ? { excludeFile: options.excludeFile } : {}),
      ...(options.days !== undefined ? { days: options.days } : {}),
      ...(options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
    });
  } catch (err: unknown) {
    remoteSnapshot.close();
    throw err;
  }
  return {
    files: localSession.files,
    bytesRead: localSession.bytesRead,
    remoteSnapshotSha256: remoteSnapshot.snapshotSha256,
    checkText: (text: string, lookupPublicMainPostings?: PublicMainPostingLookup) =>
      mergeQuoteVerdicts(
        localSession.checkText(text, lookupPublicMainPostings),
        inspectTextWithPostingLookup({
          text,
          shingleK,
          ...matcherOpts,
          ...(lookupPublicMainPostings !== undefined ? { lookupPublicMainPostings } : {}),
          lookupPostings: (key, pass) => remoteSnapshot.queryPostings(key, pass, cutoffMs),
        }),
      ),
    close: () => {
      let firstError: Error | undefined;
      try { remoteSnapshot.close(); } catch (err: unknown) { firstError = err instanceof Error ? err : new OwnerQuoteCacheError("cache_io_error"); }
      try { localSession.close(); } catch (err: unknown) { firstError ??= err instanceof Error ? err : new OwnerQuoteCacheError("cache_io_error"); }
      if (firstError !== undefined) throw firstError;
    },
  };
}

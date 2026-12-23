import {
  LOCAL_MACHINE_CODE,
  type AgentId,
  type AgentProvider,
  type MachineCode,
  type SessionLocateMissReason,
} from "@orca-board/contract";
import type {
  LocatedSession,
  LocatedSessionMeta,
  SessionLocateResult,
  SessionLocateTarget,
  SessionLocatorPort,
} from "../adapters/conversation-types.ts";
import type { AgentRuntimeTarget } from "./board-terminal-screen.ts";

export type SessionLocateReason = "initial" | "read" | "recheck" | "presend";

interface TargetFingerprint {
  readonly provider: AgentProvider;
  readonly machineCode: MachineCode;
  readonly rootPid: number | null;
  readonly foregroundPid: number | null;
}

interface CachedSessionEntry {
  readonly fingerprint: TargetFingerprint;
  readonly session: LocatedSession;
  readonly meta: LocatedSessionMeta | null;
  readonly foregroundAlive?: boolean;
  readonly reason?: SessionLocateMissReason;
}

interface InflightEntry {
  readonly key: string;
  readonly agentId: AgentId;
  promise: Promise<SessionLocateResult>;
  cancelled: boolean;
}

interface LifecycleFingerprint {
  readonly status: AgentRuntimeTarget["summary"]["status"];
  readonly turnSeq: number;
  readonly rootPid: number | null;
  readonly foregroundPid: number | null;
}

export function buildSessionLocateTarget(runtime: AgentRuntimeTarget): SessionLocateTarget | null {
  if (runtime.terminal === null || runtime.terminal.state === "finished") return null;
  return {
    provider: runtime.summary.provider,
    machineCode: runtime.summary.machineCode,
    hcMachineName: runtime.machineInfo.hcMachineName,
    machineConnected: runtime.machineInfo.machineConnected,
    rootPid: runtime.terminal.pid ?? null,
    foregroundPid: runtime.terminal.foreground?.pid ?? null,
    cwd: runtime.terminal.foreground?.cwd ?? runtime.terminal.cwd,
  };
}

function buildTargetFingerprint(target: SessionLocateTarget): TargetFingerprint {
  return {
    provider: target.provider,
    machineCode: target.machineCode,
    rootPid: target.rootPid,
    foregroundPid: target.foregroundPid,
  };
}

function sameTargetFingerprint(a: TargetFingerprint, b: TargetFingerprint): boolean {
  return (
    a.provider === b.provider &&
    a.machineCode === b.machineCode &&
    a.rootPid === b.rootPid &&
    a.foregroundPid === b.foregroundPid
  );
}

function buildInflightKey(
  agentId: AgentId,
  fp: TargetFingerprint,
  isPresend: boolean,
): string {
  return [
    agentId,
    isPresend ? "presend" : "normal",
    fp.provider,
    fp.machineCode,
    String(fp.rootPid ?? ""),
    String(fp.foregroundPid ?? ""),
  ].join("|");
}

function buildLocatedResult(entry: CachedSessionEntry): SessionLocateResult {
  return {
    kind: "located",
    session: entry.session,
    ...(entry.foregroundAlive !== undefined ? { foregroundAlive: entry.foregroundAlive } : {}),
    ...(!entry.session.fileExists && entry.reason !== undefined ? { reason: entry.reason } : {}),
  };
}

function buildRecheckedEntry(
  fingerprint: TargetFingerprint,
  check: Extract<Awaited<ReturnType<NonNullable<SessionLocatorPort["recheckCached"]>>>, { readonly kind: "located" }>,
): CachedSessionEntry {
  return {
    fingerprint,
    session: check.session,
    meta: check.meta,
    ...(check.foregroundAlive !== undefined ? { foregroundAlive: check.foregroundAlive } : {}),
    ...(!check.session.fileExists ? { reason: "transcript_missing" as const } : {}),
  };
}

/**
 * In-memory per-agent cache and in-flight coalescer (singleflight) for session
 * locating, shared across first-page reads, live SSE tailing, and pre-send
 * watermark checks.
 *
 * - Coalescing keys include target fingerprint and `isPresend` so pre-send
 *   checks never piggyback on non-presend in-flight lookups or stale PIDs.
 * - `delete(agentId)` and `clear()` invalidate any in-flight lookup so stale
 *   results never write back after an agent is removed or the cache is cleared.
 */
export class SessionLocateCache {
  private readonly locator: SessionLocatorPort;
  private readonly entries = new Map<AgentId, CachedSessionEntry>();
  private readonly inflight = new Map<string, InflightEntry>();
  private readonly lastLifecycle = new Map<AgentId, LifecycleFingerprint>();

  constructor(locator: SessionLocatorPort) {
    this.locator = locator;
  }

  delete(agentId: AgentId): void {
    this.entries.delete(agentId);
    this.lastLifecycle.delete(agentId);
    for (const [key, item] of this.inflight.entries()) {
      if (item.agentId === agentId) {
        item.cancelled = true;
        this.inflight.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.lastLifecycle.clear();
    for (const item of this.inflight.values()) {
      item.cancelled = true;
    }
    this.inflight.clear();
  }

  /** The cached session for this exact target, without any lookup. */
  peek(agentId: AgentId, target: SessionLocateTarget): LocatedSession | null {
    const cached = this.entries.get(agentId);
    return cached !== undefined && sameTargetFingerprint(cached.fingerprint, buildTargetFingerprint(target))
      ? cached.session
      : null;
  }

  /**
   * Records the latest lifecycle fields and returns `true` only when one of
   * the ADR 0015 / #1036 trigger fields actually changed (`status`, `turnSeq`,
   * `terminal.pid`, or `terminal.foreground.pid`). Ignores unrelated `updated`
   * events such as renames or pins. Strictly owned by lifecycle events so
   * concurrent first-page reads cannot swallow a pending recheck.
   */
  shouldRecheckForLifecycle(
    agentId: AgentId,
    status: AgentRuntimeTarget["summary"]["status"],
    turnSeq: number,
    runtime: AgentRuntimeTarget | null,
  ): boolean {
    const next: LifecycleFingerprint = {
      status,
      turnSeq,
      rootPid: runtime?.terminal?.pid ?? null,
      foregroundPid: runtime?.terminal?.foreground?.pid ?? null,
    };
    const prev = this.lastLifecycle.get(agentId);
    this.lastLifecycle.set(agentId, next);
    if (prev === undefined) return true;
    return (
      prev.status !== next.status ||
      prev.turnSeq !== next.turnSeq ||
      prev.rootPid !== next.rootPid ||
      prev.foregroundPid !== next.foregroundPid
    );
  }

  locate(
    agentId: AgentId,
    target: SessionLocateTarget,
    reason: SessionLocateReason,
  ): Promise<SessionLocateResult> {
    const fp = buildTargetFingerprint(target);
    const key = buildInflightKey(agentId, fp, reason === "presend");
    const existing = this.inflight.get(key);
    if (existing !== undefined) {
      return existing.promise;
    }

    const inflightEntry: InflightEntry = {
      key,
      agentId,
      promise: Promise.resolve({ kind: "empty" }),
      cancelled: false,
    };
    const promise = this.resolve(agentId, target, fp, reason, () => inflightEntry.cancelled).finally(() => {
      if (this.inflight.get(key) === inflightEntry) {
        this.inflight.delete(key);
      }
    });
    inflightEntry.promise = promise;
    this.inflight.set(key, inflightEntry);
    return promise;
  }

  private async resolve(
    agentId: AgentId,
    target: SessionLocateTarget,
    fp: TargetFingerprint,
    reason: SessionLocateReason,
    isCancelled: () => boolean,
  ): Promise<SessionLocateResult> {
    const cached = this.entries.get(agentId);
    if (cached !== undefined && sameTargetFingerprint(cached.fingerprint, fp)) {
      const reused = await this.tryReuseCached(agentId, target, cached, reason, isCancelled);
      if (reused !== null) return reused;
    }
    return this.runFullLocate(agentId, target, fp, isCancelled);
  }

  private async tryReuseCached(
    agentId: AgentId,
    target: SessionLocateTarget,
    cached: CachedSessionEntry,
    reason: SessionLocateReason,
    isCancelled: () => boolean,
  ): Promise<SessionLocateResult | null> {
    const meta = cached.meta;
    if (this.locator.recheckCached !== undefined && meta !== null && target.machineCode === LOCAL_MACHINE_CODE) {
      const check = await this.locator.recheckCached(target, meta, cached.session, {
        checkPidAlive: reason === "presend",
        checkNewLocks: reason !== "presend",
      });
      if (check.kind === "unchanged") {
        return buildLocatedResult(cached);
      }
      if (check.kind === "located") {
        const nextEntry = buildRecheckedEntry(cached.fingerprint, check);
        if (!isCancelled()) this.entries.set(agentId, nextEntry);
        return buildLocatedResult(nextEntry);
      }
      return null;
    }

    if (reason === "read" || reason === "initial") {
      return buildLocatedResult(cached);
    }
    return null;
  }

  private async runFullLocate(
    agentId: AgentId,
    target: SessionLocateTarget,
    fingerprint: TargetFingerprint,
    isCancelled: () => boolean,
  ): Promise<SessionLocateResult> {
    let result: SessionLocateResult;
    let meta: LocatedSessionMeta | null = null;
    if (this.locator.locateWithMeta !== undefined) {
      const full = await this.locator.locateWithMeta(target);
      result = full.result;
      meta = full.meta;
    } else {
      result = await this.locator.locate(target);
    }

    if (isCancelled()) return result;

    if (result.kind === "located") {
      this.entries.set(agentId, {
        fingerprint,
        session: result.session,
        meta,
        ...(result.foregroundAlive !== undefined ? { foregroundAlive: result.foregroundAlive } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
    } else if (result.kind === "empty" || result.kind === "unsupported") {
      this.entries.delete(agentId);
    }
    return result;
  }
}

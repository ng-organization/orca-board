import { LOCAL_MACHINE_CODE, type AgentId, type AgentProvider, type MachineCode } from "@orca-board/contract";
import type {
  LocatedSession,
  LocatedSessionMeta,
  SessionLocateResult,
  SessionLocateTarget,
  SessionLocatorPort,
} from "../adapters/conversation-types.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";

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

function buildLocatedResult(entry: CachedSessionEntry): SessionLocateResult {
  return {
    kind: "located",
    session: entry.session,
    ...(entry.foregroundAlive !== undefined ? { foregroundAlive: entry.foregroundAlive } : {}),
  };
}

/**
 * In-memory per-agent cache and in-flight coalescer (singleflight) for session
 * locating, shared across first-page reads, live SSE tailing, and pre-send
 * watermark checks.
 *
 * - Concurrent calls for the same agent share one in-flight locate promise.
 * - Subsequent `read` / `recheck` / `presend` calls first run the locator's
 *   subprocess-free `recheckCached` check when metadata is available.
 * - Only falls back to a full subtree locate when no cached entry exists, the
 *   terminal target fingerprint changed, or the light check reports invalidation.
 */
export class SessionLocateCache {
  private readonly locator: SessionLocatorPort;
  private readonly entries = new Map<AgentId, CachedSessionEntry>();
  private readonly inflight = new Map<AgentId, Promise<SessionLocateResult>>();
  private readonly lastLifecycle = new Map<AgentId, LifecycleFingerprint>();

  constructor(locator: SessionLocatorPort) {
    this.locator = locator;
  }

  delete(agentId: AgentId): void {
    this.entries.delete(agentId);
    this.inflight.delete(agentId);
    this.lastLifecycle.delete(agentId);
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.lastLifecycle.clear();
  }

  /**
   * Records the latest lifecycle fields and returns `true` only when one of
   * the ADR 0015 / #1036 trigger fields actually changed (`status`, `turnSeq`,
   * `terminal.pid`, or `terminal.foreground.pid`). Ignores unrelated `updated`
   * events such as renames or pins.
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

  observeRuntime(agentId: AgentId, runtime: AgentRuntimeTarget): void {
    this.lastLifecycle.set(agentId, {
      status: runtime.summary.status,
      turnSeq: runtime.summary.turnSeq,
      rootPid: runtime.terminal?.pid ?? null,
      foregroundPid: runtime.terminal?.foreground?.pid ?? null,
    });
  }

  locate(
    agentId: AgentId,
    target: SessionLocateTarget,
    reason: SessionLocateReason,
  ): Promise<SessionLocateResult> {
    const existingInflight = this.inflight.get(agentId);
    if (existingInflight !== undefined && !(reason === "presend" && this.locator.recheckCached === undefined)) {
      return existingInflight;
    }

    const promise = this.resolve(agentId, target, reason).finally(() => {
      if (this.inflight.get(agentId) === promise) {
        this.inflight.delete(agentId);
      }
    });
    this.inflight.set(agentId, promise);
    return promise;
  }

  private async resolve(
    agentId: AgentId,
    target: SessionLocateTarget,
    reason: SessionLocateReason,
  ): Promise<SessionLocateResult> {
    const fp = buildTargetFingerprint(target);
    const cached = this.entries.get(agentId);
    if (cached !== undefined && sameTargetFingerprint(cached.fingerprint, fp)) {
      const reused = await this.tryReuseCached(agentId, target, cached, reason);
      if (reused !== null) return reused;
    }
    return this.runFullLocate(agentId, target, fp);
  }

  private async tryReuseCached(
    agentId: AgentId,
    target: SessionLocateTarget,
    cached: CachedSessionEntry,
    reason: SessionLocateReason,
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
        const nextEntry: CachedSessionEntry = {
          fingerprint: cached.fingerprint,
          session: check.session,
          meta: check.meta,
          ...(check.foregroundAlive !== undefined ? { foregroundAlive: check.foregroundAlive } : {}),
        };
        this.entries.set(agentId, nextEntry);
        return buildLocatedResult(nextEntry);
      }
      return null;
    }

    // For remote targets or mock locators without `recheckCached`, reuse the
    // remembered session on non-recheck reads; `recheck` runs a full locate so
    // session switches are still observed on mocks.
    if (reason === "read" || reason === "initial") {
      return buildLocatedResult(cached);
    }
    return null;
  }

  private async runFullLocate(
    agentId: AgentId,
    target: SessionLocateTarget,
    fingerprint: TargetFingerprint,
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

    if (result.kind === "located") {
      this.entries.set(agentId, {
        fingerprint,
        session: result.session,
        meta,
        ...(result.foregroundAlive !== undefined ? { foregroundAlive: result.foregroundAlive } : {}),
      });
    } else if (result.kind === "empty" || result.kind === "unsupported") {
      this.entries.delete(agentId);
    }
    return result;
  }
}

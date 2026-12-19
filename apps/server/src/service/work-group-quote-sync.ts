import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import type { HerdrMachineView } from "../adapters/herdr-types.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import {
  deleteRemoteQuoteSnapshotDir,
  findListedRemoteMachine,
  formatQuoteSyncError,
  isInvalidMachineToken,
  resolveConnectedRemoteTarget,
  type QuoteSyncClientPort,
  type QuoteSyncDispatchPort,
  type QuoteSyncOutcome,
} from "./work-group-quote-sync-remote.ts";
import {
  heartbeatOrSyncRemoteSnapshot,
  prepareSnapshotBuffer,
  syncSnapshotToRemoteDevice,
  type PreparedSnapshotPayload,
} from "./work-group-quote-sync-transfer.ts";

const DEFAULT_QUOTE_SYNC_DEBOUNCE_MS = 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/iu;

export interface ExportedQuoteSnapshot {
  readonly snapshotSha256: string;
  readonly data: Uint8Array;
}

export interface WorkGroupQuoteSyncDeps {
  readonly client: QuoteSyncClientPort;
  readonly dispatch: QuoteSyncDispatchPort;
  exportSnapshot(): Promise<ExportedQuoteSnapshot>;
  listActiveMemberMachines(): Promise<readonly string[]>;
  now(): number;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
}

export type EnsureQuoteSnapshotResult = QuoteSyncOutcome;
type RemoveQuoteSnapshotResult = QuoteSyncOutcome;

export interface WorkGroupQuoteSync {
  ensureMachineQuoteSnapshot(machine: string): Promise<EnsureQuoteSnapshotResult>;
  notifyOwnerConversationUpdated(): void;
  sendHubHeartbeat(): Promise<QuoteSyncOutcome>;
  removeMachineQuoteSnapshot(machine: string): Promise<RemoveQuoteSnapshotResult>;
  close(): void;
  dispose(): void;
}

function resolveNonNegativeMs(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : fallback;
}

async function exportAndValidateSnapshot(
  deps: WorkGroupQuoteSyncDeps,
): Promise<{ readonly ok: true; readonly payload: PreparedSnapshotPayload } | { readonly ok: false; readonly reason: string }> {
  let exported: ExportedQuoteSnapshot;
  try {
    exported = await deps.exportSnapshot();
  } catch (err: unknown) {
    return { ok: false, reason: `Failed to export quote snapshot: ${formatQuoteSyncError(err)}` };
  }
  const sha = typeof exported.snapshotSha256 === "string" ? exported.snapshotSha256.trim() : "";
  if (!SHA256_HEX_RE.test(sha)) {
    return { ok: false, reason: "Exported quote snapshot has an invalid snapshotSha256 digest" };
  }
  if (!(exported.data instanceof Uint8Array)) {
    return { ok: false, reason: "Exported quote snapshot data must be a Uint8Array" };
  }
  return { ok: true, payload: prepareSnapshotBuffer(sha, exported.data) };
}

async function resolveActiveConnectedMachines(
  deps: WorkGroupQuoteSyncDeps,
  removedMachines: ReadonlySet<string>,
): Promise<
  | { readonly ok: true; readonly machines: readonly string[]; readonly skipped: readonly string[] }
  | { readonly ok: false; readonly reason: string }
> {
  try {
    const [activeList, machines] = await Promise.all([deps.listActiveMemberMachines(), deps.client.listMachines()]);
    const connectedByToken = new Map<string, string>();
    const knownByToken = new Map<string, string>();
    for (const m of machines) {
      if (m.name === LOCAL_MACHINE_CODE || removedMachines.has(m.name) || removedMachines.has(m.id)) continue;
      knownByToken.set(m.name, m.name);
      knownByToken.set(m.id, m.name);
      if (m.state === "connected") {
        connectedByToken.set(m.name, m.name);
        connectedByToken.set(m.id, m.name);
      }
    }
    const resolved = new Set<string>();
    const skipped = new Set<string>();
    for (const entry of activeList) {
      if (entry === LOCAL_MACHINE_CODE || removedMachines.has(entry)) continue;
      const machineName = connectedByToken.get(entry);
      if (machineName !== undefined && !removedMachines.has(machineName)) resolved.add(machineName);
      else skipped.add(knownByToken.get(entry) ?? entry);
    }
    return { ok: true, machines: [...resolved], skipped: [...skipped] };
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  }
}

type EpochSnapshot = readonly (readonly [string, number])[];

class WorkGroupQuoteSyncImpl implements WorkGroupQuoteSync {
  readonly #deps: WorkGroupQuoteSyncDeps;
  readonly #debounceMs: number;
  readonly #maxWaitMs: number;
  readonly #queue = new PerMachineSerialQueue();
  readonly #removedMachines = new Set<string>();
  readonly #dirtyMachines = new Set<string>();
  readonly #machineEpochs = new Map<string, number>();
  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  #flushChain: Promise<QuoteSyncOutcome> = Promise.resolve({ ok: true });
  #closed = false;

  constructor(deps: WorkGroupQuoteSyncDeps) {
    this.#deps = deps;
    this.#debounceMs = resolveNonNegativeMs(deps.debounceMs, DEFAULT_QUOTE_SYNC_DEBOUNCE_MS);
    this.#maxWaitMs = Math.max(this.#debounceMs, resolveNonNegativeMs(deps.maxWaitMs, this.#debounceMs * 2));
  }

  #bumpEpoch(key: string): void {
    this.#machineEpochs.set(key, (this.#machineEpochs.get(key) ?? 0) + 1);
  }

  #snapshotEpochs(keys: readonly string[]): EpochSnapshot {
    return [...new Set(keys)].map((key) => [key, this.#machineEpochs.get(key) ?? 0]);
  }

  #isRevokedSince(snapshot: EpochSnapshot): boolean {
    return snapshot.some(([key, epoch]) => (this.#machineEpochs.get(key) ?? 0) !== epoch);
  }

  #markRemoved(keys: readonly string[]): void {
    for (const key of keys) {
      this.#bumpEpoch(key);
      this.#removedMachines.add(key);
      this.#dirtyMachines.delete(key);
    }
  }

  #clearDebounceTimers(): void {
    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    }
    if (this.#maxWaitTimer !== null) {
      clearTimeout(this.#maxWaitTimer);
      this.#maxWaitTimer = null;
    }
  }

  #triggerDebouncedFlush(): void {
    this.#clearDebounceTimers();
    this.#flushChain = this.#flushChain
      .then(() => this.#flushDebouncedPush())
      .catch((err: unknown): QuoteSyncOutcome => ({ ok: false, reason: formatQuoteSyncError(err) }));
  }

  #isInvalidOrHub(machine: string): string | null {
    if (isInvalidMachineToken(machine)) return "Invalid target machine identifier";
    if (machine === LOCAL_MACHINE_CODE) return "Hub local machine (m1) is never a remote quote snapshot target";
    return null;
  }

  #removedOutcome(machineName: string): QuoteSyncOutcome {
    return { ok: false, reason: `Remote machine "${machineName}" was removed during sync` };
  }

  #isMachineCancelled(machineName: string, epoch: EpochSnapshot): boolean {
    return this.#closed || this.#removedMachines.has(machineName) || this.#isRevokedSince(epoch);
  }

  async #runActiveMachineOp(
    machineName: string,
    payload: PreparedSnapshotPayload,
    mode: "heartbeat" | "push",
    failures?: string[],
  ): Promise<void> {
    if (this.#closed || this.#removedMachines.has(machineName)) return;
    const epoch = this.#snapshotEpochs([machineName]);
    const isCancelled = (): boolean => this.#isMachineCancelled(machineName, epoch);
    await this.#queue.run(machineName, async () => {
      if (isCancelled()) return;
      const fn = mode === "heartbeat" ? heartbeatOrSyncRemoteSnapshot : syncSnapshotToRemoteDevice;
      const outcome = await fn(this.#deps.client, this.#deps.dispatch, machineName, payload, this.#deps.now(), isCancelled);
      if (isCancelled()) return;
      if (outcome.ok) this.#dirtyMachines.delete(machineName);
      else {
        this.#dirtyMachines.add(machineName);
        failures?.push(`${machineName}: ${outcome.reason}`);
      }
    });
  }

  async ensureMachineQuoteSnapshot(machine: string): Promise<EnsureQuoteSnapshotResult> {
    if (this.#deps.dispatch.writeFile === undefined) {
      return { ok: false, reason: "HerdrDispatchPort.writeFile is unavailable" };
    }
    const invalidReason = this.#isInvalidOrHub(machine);
    if (invalidReason !== null) return { ok: false, reason: invalidReason };
    const entryEpoch = this.#snapshotEpochs([machine]);
    const target = await resolveConnectedRemoteTarget(this.#deps.client, machine);
    if (!target.ok) return target;
    if (this.#isRevokedSince(entryEpoch)) return this.#removedOutcome(target.machineName);
    const fullEpochs = this.#snapshotEpochs([machine, target.machineName, target.machineId]);
    const exported = await exportAndValidateSnapshot(this.#deps);
    if (!exported.ok) return exported;
    if (this.#isRevokedSince(fullEpochs)) return this.#removedOutcome(target.machineName);
    return this.#queue.run(target.machineName, async () => {
      if (this.#isRevokedSince(fullEpochs)) return this.#removedOutcome(target.machineName);
      const outcome = await syncSnapshotToRemoteDevice(
        this.#deps.client, this.#deps.dispatch, target.machineName, exported.payload, this.#deps.now(),
        () => this.#isRevokedSince(fullEpochs),
      );
      if (this.#isRevokedSince(fullEpochs)) return this.#removedOutcome(target.machineName);
      if (outcome.ok) {
        for (const k of [target.machineName, target.machineId, machine]) this.#removedMachines.delete(k);
        this.#dirtyMachines.delete(target.machineName);
      } else {
        this.#dirtyMachines.add(target.machineName);
      }
      return outcome;
    });
  }

  notifyOwnerConversationUpdated(): void {
    if (this.#closed) return;
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#triggerDebouncedFlush();
    }, this.#debounceMs);
    if (this.#maxWaitTimer === null) {
      this.#maxWaitTimer = setTimeout(() => {
        this.#triggerDebouncedFlush();
      }, this.#maxWaitMs);
    }
  }

  async sendHubHeartbeat(): Promise<QuoteSyncOutcome> {
    if (this.#closed) return { ok: false, reason: "Quote snapshot sync service is closed" };
    if (this.#deps.dispatch.writeFile === undefined) {
      return { ok: false, reason: "HerdrDispatchPort.writeFile is unavailable" };
    }
    const resolved = await resolveActiveConnectedMachines(this.#deps, this.#removedMachines);
    if (!resolved.ok) return resolved;
    for (const skipped of resolved.skipped) this.#dirtyMachines.add(skipped);
    if (resolved.machines.length === 0) return { ok: true };
    const exported = await exportAndValidateSnapshot(this.#deps);
    if (!exported.ok) return exported;
    const failures: string[] = [];
    await Promise.all(resolved.machines.map((m) => this.#runActiveMachineOp(m, exported.payload, "heartbeat", failures)));
    return failures.length === 0 ? { ok: true } : { ok: false, reason: failures.join("; ") };
  }

  async removeMachineQuoteSnapshot(machine: string): Promise<RemoveQuoteSnapshotResult> {
    const invalidReason = this.#isInvalidOrHub(machine);
    if (invalidReason !== null) return { ok: false, reason: invalidReason };
    this.#markRemoved([machine]);
    let machines: readonly HerdrMachineView[];
    try {
      machines = await this.#deps.client.listMachines();
    } catch (err: unknown) {
      return { ok: false, reason: formatQuoteSyncError(err) };
    }
    const target = findListedRemoteMachine(machines, machine);
    if (target === undefined) return { ok: false, reason: `Unknown remote machine "${machine}"` };
    this.#markRemoved([target.name, target.id]);
    return this.#queue.run(target.name, async (): Promise<RemoveQuoteSnapshotResult> => {
      if (target.state !== "connected") return { ok: false, reason: `Remote machine "${target.name}" is ${target.state}` };
      return deleteRemoteQuoteSnapshotDir(this.#deps.client, target.name);
    });
  }

  close(): void {
    this.#closed = true;
    this.#clearDebounceTimers();
  }

  dispose(): void {
    this.close();
  }

  async #flushDebouncedPush(): Promise<QuoteSyncOutcome> {
    if (this.#closed || this.#deps.dispatch.writeFile === undefined) return { ok: true };
    const resolved = await resolveActiveConnectedMachines(this.#deps, this.#removedMachines);
    if (!resolved.ok) return resolved;
    for (const skipped of resolved.skipped) this.#dirtyMachines.add(skipped);
    if (resolved.machines.length === 0) return { ok: true };
    const exported = await exportAndValidateSnapshot(this.#deps);
    if (!exported.ok) return exported;
    await Promise.all(resolved.machines.map((m) => this.#runActiveMachineOp(m, exported.payload, "push")));
    return { ok: true };
  }
}

export function createWorkGroupQuoteSync(deps: WorkGroupQuoteSyncDeps): WorkGroupQuoteSync {
  return new WorkGroupQuoteSyncImpl(deps);
}

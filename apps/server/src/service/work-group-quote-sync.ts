import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import type { HerdrMachineView } from "../adapters/herdr-types.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import {
  deleteRemoteQuoteSnapshotDir,
  formatQuoteSyncError,
  type QuoteSyncClientPort,
  type QuoteSyncDispatchPort,
  type QuoteSyncOutcome,
} from "./work-group-quote-sync-remote.ts";
import {
  prepareSnapshotBuffer,
  refreshRemoteHeartbeatOnly,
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
}

export type EnsureQuoteSnapshotResult = QuoteSyncOutcome;

export interface WorkGroupQuoteSync {
  ensureMachineQuoteSnapshot(machine: string): Promise<EnsureQuoteSnapshotResult>;
  notifyOwnerConversationUpdated(): void;
  sendHubHeartbeat(): Promise<void>;
  removeMachineQuoteSnapshot(machine: string): Promise<void>;
  close(): void;
  dispose(): void;
}

function resolveDebounceMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  return DEFAULT_QUOTE_SYNC_DEBOUNCE_MS;
}

function isInvalidMachineToken(raw: unknown): boolean {
  return typeof raw !== "string" || raw.trim().length === 0 || raw.includes("\0");
}

function findListedRemoteMachine(
  machines: readonly HerdrMachineView[],
  requested: string,
): HerdrMachineView | undefined {
  return machines.find(
    (m) => m.name !== LOCAL_MACHINE_CODE && (m.name === requested || m.id === requested),
  );
}

async function resolveConnectedRemoteTarget(
  client: QuoteSyncClientPort,
  requested: unknown,
): Promise<
  | { readonly ok: true; readonly machineName: string; readonly machineId: string }
  | { readonly ok: false; readonly reason: string }
> {
  if (typeof requested !== "string" || requested.trim().length === 0 || requested.includes("\0")) {
    return { ok: false, reason: "Invalid target machine identifier" };
  }
  if (requested === LOCAL_MACHINE_CODE) {
    return { ok: false, reason: "Hub local machine (m1) is never a remote quote snapshot target" };
  }
  let machines: readonly HerdrMachineView[];
  try {
    machines = await client.listMachines();
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  }
  const target = findListedRemoteMachine(machines, requested);
  if (target === undefined) return { ok: false, reason: `Unknown remote machine "${requested}"` };
  if (target.state !== "connected") {
    return { ok: false, reason: `Remote machine "${target.name}" is ${target.state}` };
  }
  return { ok: true, machineName: target.name, machineId: target.id };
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
): Promise<{ readonly ok: true; readonly machines: readonly string[] } | { readonly ok: false; readonly reason: string }> {
  try {
    const [activeList, machines] = await Promise.all([
      deps.listActiveMemberMachines(),
      deps.client.listMachines(),
    ]);
    const connectedByToken = new Map<string, string>();
    for (const m of machines) {
      if (m.name === LOCAL_MACHINE_CODE || m.state !== "connected") continue;
      if (removedMachines.has(m.name) || removedMachines.has(m.id)) continue;
      connectedByToken.set(m.name, m.name);
      connectedByToken.set(m.id, m.name);
    }
    const resolved = new Set<string>();
    for (const entry of activeList) {
      if (entry === LOCAL_MACHINE_CODE || removedMachines.has(entry)) continue;
      const machineName = connectedByToken.get(entry);
      if (machineName !== undefined && !removedMachines.has(machineName)) {
        resolved.add(machineName);
      }
    }
    return { ok: true, machines: [...resolved] };
  } catch (err: unknown) {
    return { ok: false, reason: formatQuoteSyncError(err) };
  }
}

class WorkGroupQuoteSyncImpl implements WorkGroupQuoteSync {
  readonly #deps: WorkGroupQuoteSyncDeps;
  readonly #debounceMs: number;
  readonly #queue = new PerMachineSerialQueue();
  readonly #removedMachines = new Set<string>();
  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #flushChain: Promise<QuoteSyncOutcome> = Promise.resolve({ ok: true });
  #closed = false;

  constructor(deps: WorkGroupQuoteSyncDeps) {
    this.#deps = deps;
    this.#debounceMs = resolveDebounceMs(deps.debounceMs);
  }

  async ensureMachineQuoteSnapshot(machine: string): Promise<EnsureQuoteSnapshotResult> {
    if (this.#deps.dispatch.writeFile === undefined) {
      return { ok: false, reason: "HerdrDispatchPort.writeFile is unavailable" };
    }
    const target = await resolveConnectedRemoteTarget(this.#deps.client, machine);
    if (!target.ok) return target;
    const exported = await exportAndValidateSnapshot(this.#deps);
    if (!exported.ok) return exported;
    return this.#queue.run(target.machineName, async () => {
      const outcome = await syncSnapshotToRemoteDevice(
        this.#deps.client,
        this.#deps.dispatch,
        target.machineName,
        exported.payload,
        this.#deps.now(),
      );
      if (outcome.ok) {
        this.#removedMachines.delete(target.machineName);
        this.#removedMachines.delete(target.machineId);
        this.#removedMachines.delete(machine);
      }
      return outcome;
    });
  }

  notifyOwnerConversationUpdated(): void {
    if (this.#closed) return;
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      this.#flushChain = this.#flushChain.then(() => this.#flushDebouncedPush());
    }, this.#debounceMs);
  }

  async sendHubHeartbeat(): Promise<void> {
    if (this.#deps.dispatch.writeFile === undefined) return;
    const resolved = await resolveActiveConnectedMachines(this.#deps, this.#removedMachines);
    if (!resolved.ok) throw new Error(resolved.reason);
    if (resolved.machines.length === 0) return;
    await Promise.all(
      resolved.machines.map((machineName) => {
        if (this.#removedMachines.has(machineName)) return Promise.resolve();
        return this.#queue.run(machineName, async () => {
          if (this.#removedMachines.has(machineName)) return;
          await refreshRemoteHeartbeatOnly(
            this.#deps.client,
            this.#deps.dispatch,
            machineName,
            this.#deps.now(),
          );
        });
      }),
    );
  }

  async removeMachineQuoteSnapshot(machine: string): Promise<void> {
    if (isInvalidMachineToken(machine) || machine === LOCAL_MACHINE_CODE) return;
    this.#removedMachines.add(machine);
    const machines = await this.#deps.client.listMachines();
    const target = findListedRemoteMachine(machines, machine);
    if (target === undefined) return;
    this.#removedMachines.add(target.name);
    this.#removedMachines.add(target.id);
    await this.#queue.run(target.name, async () => {
      if (target.state !== "connected") return;
      const deleted = await deleteRemoteQuoteSnapshotDir(this.#deps.client, target.name);
      if (!deleted.ok) throw new Error(deleted.reason);
    });
  }

  close(): void {
    this.#closed = true;
    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    }
  }

  dispose(): void {
    this.close();
  }

  async #flushDebouncedPush(): Promise<QuoteSyncOutcome> {
    if (this.#closed || this.#deps.dispatch.writeFile === undefined) return { ok: true };
    const resolved = await resolveActiveConnectedMachines(this.#deps, this.#removedMachines);
    if (!resolved.ok) return resolved;
    if (resolved.machines.length === 0) return { ok: true };
    const exported = await exportAndValidateSnapshot(this.#deps);
    if (!exported.ok) return exported;
    await Promise.all(
      resolved.machines.map((machineName) => {
        if (this.#removedMachines.has(machineName) || this.#closed) return Promise.resolve();
        return this.#queue.run(machineName, async () => {
          if (this.#removedMachines.has(machineName) || this.#closed) return;
          await syncSnapshotToRemoteDevice(
            this.#deps.client,
            this.#deps.dispatch,
            machineName,
            exported.payload,
            this.#deps.now(),
          );
        });
      }),
    );
    return { ok: true };
  }
}

export function createWorkGroupQuoteSync(deps: WorkGroupQuoteSyncDeps): WorkGroupQuoteSync {
  return new WorkGroupQuoteSyncImpl(deps);
}

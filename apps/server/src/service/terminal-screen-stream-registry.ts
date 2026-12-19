import {
  LOCAL_MACHINE_CODE,
  type DeviceId,
  type MachineCode,
  type ResizeTerminalScreenOutput,
  type SendTerminalScreenOutput,
  type TerminalId,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type {
  HerdrAttachSession,
  HerdrClientPort,
  HerdrFramedTerminalSyncResult,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";

export interface ResizeWatchTarget {
  readonly terminal: HerdrTerminal | null;
  readonly hcAddress: string | null;
  readonly machineInfo: { readonly machineCode: MachineCode; readonly machineConnected: boolean };
}

export interface ActiveTerminalScreenStreamEntry {
  readonly streamId: string;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  readonly deviceId: DeviceId | null;
  readonly session: HerdrAttachSession;
  readonly notifyResize: (cols: number, rows: number) => void;
  readonly close: () => void;
  readonly isClosed: () => boolean;
}

export type ResizeTerminalScreenResult =
  | { readonly ok: true; readonly output: ResizeTerminalScreenOutput }
  | { readonly ok: false; readonly code: "TERMINAL_NOT_FOUND"; readonly terminalId: TerminalId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode };

export type SendTerminalScreenInputResult =
  | { readonly ok: true; readonly output: SendTerminalScreenOutput }
  | { readonly ok: false; readonly code: "TERMINAL_NOT_FOUND"; readonly terminalId: TerminalId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode };

export class TerminalScreenStreamRegistry {
  private readonly byStreamId = new Map<string, ActiveTerminalScreenStreamEntry>();

  register(entry: ActiveTerminalScreenStreamEntry): void {
    if (entry.isClosed()) return;
    this.byStreamId.set(entry.streamId, entry);
  }

  unregister(streamId: string): void {
    this.byStreamId.delete(streamId);
  }

  get(streamId: string): ActiveTerminalScreenStreamEntry | undefined {
    const entry = this.byStreamId.get(streamId);
    if (entry !== undefined && entry.isClosed()) {
      this.byStreamId.delete(streamId);
      return undefined;
    }
    return entry;
  }

  notifyTerminalSize(hcAddress: string, cols: number, rows: number): void {
    for (const entry of [...this.byStreamId.values()]) {
      if (entry.isClosed()) {
        this.byStreamId.delete(entry.streamId);
        continue;
      }
      if (entry.hcAddress === hcAddress) {
        entry.notifyResize(cols, rows);
      }
    }
  }

  closeAll(): void {
    for (const entry of [...this.byStreamId.values()]) {
      this.byStreamId.delete(entry.streamId);
      entry.close();
    }
  }
}

function isActiveRegistryEntry(
  registry: TerminalScreenStreamRegistry,
  streamId: string,
  entry: ActiveTerminalScreenStreamEntry,
): boolean {
  return !entry.isClosed() && registry.get(streamId) === entry;
}

function closeAndUnregisterEntry(
  registry: TerminalScreenStreamRegistry,
  entry: ActiveTerminalScreenStreamEntry,
): void {
  entry.close();
  registry.unregister(entry.streamId);
}

function mapResizeRpcFailure(params: {
  readonly err: unknown;
  readonly wasActive: boolean;
  readonly terminalId: TerminalId;
  readonly machineCode: MachineCode;
}): ResizeTerminalScreenResult {
  const kind = extractHerdrRpcErrorKind(params.err);
  if (!params.wasActive || kind === "not_found" || kind === "finished") {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId: params.terminalId };
  }
  return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: params.machineCode };
}

export async function executeResizeTerminalScreen(params: {
  readonly target: ResizeWatchTarget | null;
  readonly terminalId: TerminalId;
  readonly streamId: string;
  readonly cols: number;
  readonly rows: number;
  readonly deviceId?: DeviceId | null;
  readonly registry: TerminalScreenStreamRegistry;
  readonly herdrClient: HerdrClientPort;
}): Promise<ResizeTerminalScreenResult> {
  const { target, terminalId } = params;
  const callerDeviceId = params.deviceId ?? null;
  const entry = params.registry.get(params.streamId);
  if (entry === undefined || entry.terminalId !== terminalId || entry.deviceId !== callerDeviceId) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  if (target === null || target.hcAddress === null || target.terminal?.state === "finished") {
    closeAndUnregisterEntry(params.registry, entry);
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  const { machineCode, machineConnected } = target.machineInfo;
  if ((machineCode !== LOCAL_MACHINE_CODE && !machineConnected) || entry.session.sendResize === undefined) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
  }
  let synced: HerdrFramedTerminalSyncResult | undefined;
  try {
    entry.session.sendResize(params.cols, params.rows);
    if (params.herdrClient.syncFramedTerminal !== undefined) {
      synced = await params.herdrClient.syncFramedTerminal(entry.hcAddress, entry.session);
    }
  } catch (err: unknown) {
    const wasActive = isActiveRegistryEntry(params.registry, params.streamId, entry);
    closeAndUnregisterEntry(params.registry, entry);
    return mapResizeRpcFailure({ err, wasActive, terminalId, machineCode });
  }
  if (synced?.state === "finished") {
    closeAndUnregisterEntry(params.registry, entry);
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  if (!isActiveRegistryEntry(params.registry, params.streamId, entry)) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  const cols = synced?.cols ?? params.cols;
  const rows = synced?.rows ?? params.rows;
  params.registry.notifyTerminalSize(entry.hcAddress, cols, rows);
  return { ok: true, output: { cols, rows } };
}

export function executeSendTerminalScreenInput(params: {
  readonly target: ResizeWatchTarget | null;
  readonly terminalId: TerminalId;
  readonly streamId: string;
  readonly data: string;
  readonly deviceId: DeviceId | null;
  readonly registry: TerminalScreenStreamRegistry;
}): SendTerminalScreenInputResult {
  const { target, terminalId } = params;
  const entry = params.registry.get(params.streamId);
  if (
    params.deviceId === null ||
    entry === undefined ||
    entry.terminalId !== terminalId ||
    entry.deviceId !== params.deviceId
  ) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  if (target === null || target.hcAddress === null || target.terminal?.state === "finished") {
    closeAndUnregisterEntry(params.registry, entry);
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  const { machineCode, machineConnected } = target.machineInfo;
  if ((machineCode !== LOCAL_MACHINE_CODE && !machineConnected) || entry.session.sendInput === undefined) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
  }
  const payload = Buffer.from(params.data, "utf8");
  try {
    entry.session.sendInput(payload);
  } catch (err: unknown) {
    const wasActive = isActiveRegistryEntry(params.registry, params.streamId, entry);
    closeAndUnregisterEntry(params.registry, entry);
    const kind = extractHerdrRpcErrorKind(err);
    if (!wasActive || kind === "not_found" || kind === "finished") {
      return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
    }
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
  }
  return { ok: true, output: { bytes: payload.length } };
}

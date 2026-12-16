import {
  LOCAL_MACHINE_CODE,
  type MachineCode,
  type ResizeTerminalScreenOutput,
  type TerminalId,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrAttachSession, HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";

export interface ResizeWatchTarget {
  readonly terminal: HerdrTerminal | null;
  readonly hcAddress: string | null;
  readonly machineInfo: { readonly machineCode: MachineCode; readonly machineConnected: boolean };
}

export interface ActiveTerminalScreenStreamEntry {
  readonly streamId: string;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  readonly session: HerdrAttachSession;
  readonly notifyResize: (cols: number, rows: number) => void;
  readonly close: () => void;
  readonly isClosed: () => boolean;
}

export type ResizeTerminalScreenResult =
  | { readonly ok: true; readonly output: ResizeTerminalScreenOutput }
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

export async function executeResizeTerminalScreen(params: {
  readonly target: ResizeWatchTarget | null;
  readonly terminalId: TerminalId;
  readonly streamId: string;
  readonly cols: number;
  readonly rows: number;
  readonly registry: TerminalScreenStreamRegistry;
  readonly herdrClient: HerdrClientPort;
}): Promise<ResizeTerminalScreenResult> {
  const { target, terminalId } = params;
  if (target === null || target.hcAddress === null || target.terminal?.state === "finished") {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  const entry = params.registry.get(params.streamId);
  if (entry === undefined || entry.terminalId !== terminalId) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  if (
    target.machineInfo.machineCode !== LOCAL_MACHINE_CODE &&
    !target.machineInfo.machineConnected
  ) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineInfo.machineCode };
  }
  if (entry.session.sendResize === undefined) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineInfo.machineCode };
  }
  try {
    entry.session.sendResize(params.cols, params.rows);
    if (params.herdrClient.syncFramedTerminal !== undefined) {
      await params.herdrClient.syncFramedTerminal(entry.hcAddress);
    }
  } catch (err: unknown) {
    const kind = extractHerdrRpcErrorKind(err);
    if (kind === "not_found" || kind === "finished") {
      params.registry.unregister(params.streamId);
      return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
    }
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineInfo.machineCode };
  }
  params.registry.notifyTerminalSize(entry.hcAddress, params.cols, params.rows);
  return { ok: true, output: { cols: params.cols, rows: params.rows } };
}

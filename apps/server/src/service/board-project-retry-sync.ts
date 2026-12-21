import { LOCAL_MACHINE_CODE, type MachineCode } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { BoardRuntimeState } from "./board-agent-publishing.ts";
import { getEffectiveCwd } from "./board-reconciler.ts";

export function isDirectoryActiveOnBoard(
  state: BoardRuntimeState,
  machineCode: MachineCode,
  cwd: string,
): boolean {
  if (machineCode !== LOCAL_MACHINE_CODE) {
    const info = state.machines.getByCode(machineCode);
    if (info === undefined || info.state !== "connected") return false;
  }
  for (const terminal of state.terminalsByAddress.values()) {
    const info = state.machines.resolveForAddress(terminal.address);
    if (info?.machineCode === machineCode && getEffectiveCwd(terminal) === cwd) {
      return true;
    }
  }
  return false;
}

export function cancelDisconnectedMachineRetriesOnBoard(state: BoardRuntimeState): void {
  for (const info of state.machines.list()) {
    if (info.state !== "connected") {
      state.options.projectResolver.cancelRetriesForMachine?.(info.machineCode);
    }
  }
  state.options.projectResolver.pruneInactiveRetries?.();
}

export function cancelProjectRetryIfUnusedOnBoard(
  state: BoardRuntimeState,
  machineCode: MachineCode | null,
  removedTerminal: HerdrTerminal | undefined,
): void {
  if (machineCode !== null && removedTerminal !== undefined) {
    const cwd = getEffectiveCwd(removedTerminal);
    if (!isDirectoryActiveOnBoard(state, machineCode, cwd)) {
      state.options.projectResolver.cancelRetry?.(machineCode, cwd);
    }
  }
  state.options.projectResolver.pruneInactiveRetries?.();
}

export async function reconcileTerminalsForResolvedDirectoryOnBoard(
  state: BoardRuntimeState,
  machineCode: MachineCode,
  cwd: string,
  reconcileTerminal: (terminal: HerdrTerminal) => Promise<unknown>,
): Promise<void> {
  const matching: HerdrTerminal[] = [];
  for (const terminal of state.terminalsByAddress.values()) {
    const info = state.machines.resolveForAddress(terminal.address);
    if (info?.machineCode === machineCode && getEffectiveCwd(terminal) === cwd) {
      matching.push(terminal);
    }
  }
  for (const terminal of matching) {
    await reconcileTerminal(terminal);
  }
}

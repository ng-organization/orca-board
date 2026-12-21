import type { MachineCode } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { BoardRuntimeState } from "./board-agent-publishing.ts";
import { getEffectiveCwd } from "./board-reconciler.ts";

export function cancelDisconnectedMachineRetriesOnBoard(state: BoardRuntimeState): void {
  for (const info of state.machines.list()) {
    if (info.state !== "connected") {
      state.options.projectResolver.cancelRetriesForMachine?.(info.machineCode);
    }
  }
}

export function cancelProjectRetryIfUnusedOnBoard(
  state: BoardRuntimeState,
  machineCode: MachineCode | null,
  removedTerminal: HerdrTerminal | undefined,
): void {
  if (machineCode === null || removedTerminal === undefined) return;
  const cwd = getEffectiveCwd(removedTerminal);
  for (const terminal of state.terminalsByAddress.values()) {
    const info = state.machines.resolveForAddress(terminal.address);
    if (info?.machineCode === machineCode && getEffectiveCwd(terminal) === cwd) {
      return;
    }
  }
  state.options.projectResolver.cancelRetry?.(machineCode, cwd);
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

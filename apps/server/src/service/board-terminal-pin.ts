import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  type MachineCode,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { BoardRuntimeState } from "./board-agent-publishing.ts";
import { mergeWrittenLabelIntoBoard } from "./board-agent-rename.ts";
import type { PinTerminalResult, TerminalRuntimeTarget } from "./board-terminal-screen.ts";
import {
  HerdrLabelWriterUnavailableError,
  classifyHerdrLabelWriteError,
  type LabelWriteFn,
} from "./name-label-writer.ts";
import { ORCA_PINNED_LABEL, parseOrcaPinnedLabel } from "./pin-label.ts";

export interface ExecutePinTerminalParams {
  readonly state: BoardRuntimeState;
  readonly target: TerminalRuntimeTarget | null;
  readonly terminalId: TerminalId;
  readonly pinned: boolean;
  readonly enqueueWork: <T>(work: () => Promise<T>) => Promise<T>;
}

type ExclusivePinStep =
  | { readonly kind: "not_found" }
  | { readonly kind: "machine_unreachable"; readonly machineCode: MachineCode }
  | { readonly kind: "ok"; readonly pinnedAt: string | null; readonly unchanged: boolean };

type QueuedPinTargetState =
  | { readonly kind: "not_found" }
  | { readonly kind: "machine_unreachable"; readonly machineCode: MachineCode }
  | { readonly kind: "ready"; readonly terminal: HerdrTerminal };

function mapPinWriteError(
  terminalId: TerminalId,
  machineCode: MachineCode,
  err: unknown,
): Exclude<PinTerminalResult, { readonly ok: true }> {
  switch (classifyHerdrLabelWriteError(machineCode, err)) {
    case "not_found":
      return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
    case "machine_unreachable":
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
    case "invalid_params":
    case "backend_unavailable":
      return { ok: false, code: "BACKEND_UNAVAILABLE" };
  }
}

function isListedOnBoard(
  state: BoardRuntimeState,
  terminalId: TerminalId,
  hcAddress: string,
): boolean {
  const agentId = AgentIdSchema.parse(terminalId);
  if (state.addressByAgentId.get(agentId) !== hcAddress) {
    return false;
  }
  return (
    state.publishedByAgentId.has(agentId) || state.plainTerminals.get(terminalId) !== undefined
  );
}

function isRemoteMachineConnected(
  state: BoardRuntimeState,
  machineCode: MachineCode,
  hcAddress: string,
): boolean {
  const resolved = state.machines.resolveForAddress(hcAddress);
  if (resolved !== null) {
    return resolved.machineConnected;
  }
  return state.machines.getByCode(machineCode)?.state === "connected";
}

function inspectQueuedPinTarget(params: {
  readonly state: BoardRuntimeState;
  readonly terminalId: TerminalId;
  readonly machineCode: MachineCode;
  readonly hcAddress: string;
}): QueuedPinTargetState {
  const { state, terminalId, machineCode, hcAddress } = params;
  const current = state.terminalsByAddress.get(hcAddress);
  if (!isListedOnBoard(state, terminalId, hcAddress) || current === undefined) {
    return { kind: "not_found" };
  }
  if (
    machineCode !== LOCAL_MACHINE_CODE &&
    !isRemoteMachineConnected(state, machineCode, hcAddress)
  ) {
    return { kind: "machine_unreachable", machineCode };
  }
  return { kind: "ready", terminal: current };
}

async function reconcileWrittenPin(
  state: BoardRuntimeState,
  terminalId: TerminalId,
  hcAddress: string,
  written: HerdrTerminal,
): Promise<{ readonly pinnedAt: string | null } | null> {
  const merged = await mergeWrittenLabelIntoBoard(
    state,
    hcAddress,
    ORCA_PINNED_LABEL,
    written,
  );
  if (!merged || !isListedOnBoard(state, terminalId, hcAddress)) return null;
  const latestLabels = state.terminalsByAddress.get(hcAddress)?.labels ?? {};
  return { pinnedAt: parseOrcaPinnedLabel(latestLabels) };
}

async function performExclusivePinStep(params: {
  readonly state: BoardRuntimeState;
  readonly terminalId: TerminalId;
  readonly machineCode: MachineCode;
  readonly hcAddress: string;
  readonly pinned: boolean;
  readonly writeLabel: LabelWriteFn;
  readonly enqueueWork: <T>(work: () => Promise<T>) => Promise<T>;
}): Promise<ExclusivePinStep> {
  const { state, terminalId, machineCode, hcAddress, pinned, writeLabel, enqueueWork } = params;
  const targetState = await enqueueWork(() =>
    Promise.resolve(inspectQueuedPinTarget({ state, terminalId, machineCode, hcAddress })),
  );
  if (targetState.kind !== "ready") {
    return targetState;
  }
  const existingPinnedAt = parseOrcaPinnedLabel(targetState.terminal.labels);
  if (pinned && existingPinnedAt !== null) {
    if (
      !state.options.herdrClient.isConnected() ||
      state.options.herdrClient.setTerminalLabels === undefined
    ) {
      throw new HerdrLabelWriterUnavailableError();
    }
    return { kind: "ok", pinnedAt: existingPinnedAt, unchanged: true };
  }
  const nextValue = pinned ? String(state.now().getTime()) : "";
  const written = await writeLabel(ORCA_PINNED_LABEL, nextValue);
  const reconciled = await enqueueWork(() =>
    reconcileWrittenPin(state, terminalId, hcAddress, written),
  );
  if (reconciled === null) {
    return { kind: "not_found" };
  }
  return { kind: "ok", pinnedAt: reconciled.pinnedAt, unchanged: false };
}

export async function executePinTerminal(
  params: ExecutePinTerminalParams,
): Promise<PinTerminalResult> {
  const { state, target, terminalId, pinned, enqueueWork } = params;
  if (target === null) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  const { machineCode, machineConnected } = target.machineInfo;
  if (machineCode !== LOCAL_MACHINE_CODE && !machineConnected) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
  }
  if (target.hcAddress === null) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  if (
    !state.options.herdrClient.isConnected() ||
    state.options.herdrClient.setTerminalLabels === undefined
  ) {
    return { ok: false, code: "BACKEND_UNAVAILABLE" };
  }
  const hcAddress = target.hcAddress;
  let step: ExclusivePinStep;
  try {
    step = await state.nameLabelWriter.runExclusive(hcAddress, (writeLabel) =>
      performExclusivePinStep({
        state,
        terminalId,
        machineCode,
        hcAddress,
        pinned,
        writeLabel,
        enqueueWork,
      }),
    );
  } catch (err: unknown) {
    return mapPinWriteError(terminalId, machineCode, err);
  }
  switch (step.kind) {
    case "not_found":
      return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
    case "machine_unreachable":
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: step.machineCode };
    case "ok":
      state.options.logger.operation("terminal_pinned", {
        terminalId,
        pinned,
        unchanged: step.unchanged,
      });
      return { ok: true, output: { terminalId, pinnedAt: step.pinnedAt } };
  }
}

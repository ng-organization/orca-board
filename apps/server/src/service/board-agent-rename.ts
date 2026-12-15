import {
  LOCAL_MACHINE_CODE,
  MAX_AGENT_NAME_LENGTH,
  type AgentId,
  type AgentSummary,
  type MachineCode,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { BoardRuntimeState } from "./board-agent-publishing.ts";
import { ORCA_NAME_LABEL } from "./board-helpers.ts";
import { applyFactEventToBoard } from "./board-snapshot-apply.ts";
import type { AgentRuntimeTarget, RenameAgentResult } from "./board-terminal-screen.ts";
import { classifyHerdrLabelWriteError } from "./name-label-writer.ts";

export interface ExecuteRenameAgentParams {
  readonly state: BoardRuntimeState;
  readonly runtime: AgentRuntimeTarget | null;
  readonly agentId: AgentId;
  readonly rawName: string;
  readonly enqueueWork: <T>(work: () => Promise<T>) => Promise<T>;
}

function mapRenameWriteError(
  agentId: AgentId,
  machineCode: MachineCode,
  err: unknown,
): Exclude<RenameAgentResult, { readonly ok: true }> {
  switch (classifyHerdrLabelWriteError(machineCode, err)) {
    case "not_found":
      return { ok: false, code: "AGENT_NOT_FOUND", agentId };
    case "invalid_params":
      return { ok: false, code: "INVALID_INPUT", field: "name" };
    case "machine_unreachable":
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
    case "backend_unavailable":
      return { ok: false, code: "BACKEND_UNAVAILABLE" };
  }
}

/**
 * Folds only the written `labelKey` into the entry the board holds now, through the same
 * path as a `labels` event: a status, turn or finish that arrived while the write was in
 * flight is kept, and a terminal that has since gone is not brought back.
 */
export async function mergeWrittenLabelIntoBoard(
  state: BoardRuntimeState,
  hcAddress: string,
  labelKey: string,
  written: HerdrTerminal,
): Promise<boolean> {
  const current = state.terminalsByAddress.get(hcAddress);
  if (current === undefined) return false;
  const writtenValue = written.labels[labelKey];
  const labels: Record<string, string> = Object.fromEntries(
    Object.entries(current.labels).filter(([key]) => key !== labelKey),
  );
  if (writtenValue !== undefined && writtenValue.length > 0) {
    labels[labelKey] = writtenValue;
  }
  await applyFactEventToBoard(state, {
    seq: 0,
    type: "labels",
    terminal: hcAddress,
    data: { labels },
  });
  return true;
}

export async function executeRenameAgent(
  params: ExecuteRenameAgentParams,
): Promise<RenameAgentResult> {
  const { state, runtime, agentId, rawName, enqueueWork } = params;
  if (runtime === null) {
    return { ok: false, code: "AGENT_NOT_FOUND", agentId };
  }
  if (runtime.summary.machineCode !== LOCAL_MACHINE_CODE && !runtime.machineInfo.machineConnected) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
  }
  if (runtime.hcAddress === null) {
    return { ok: false, code: "AGENT_NOT_FOUND", agentId };
  }
  if (!state.options.herdrClient.isConnected() || state.options.herdrClient.setTerminalLabels === undefined) {
    return { ok: false, code: "BACKEND_UNAVAILABLE" };
  }
  const hcAddress = runtime.hcAddress;
  const normalizedName = rawName.trim().slice(0, MAX_AGENT_NAME_LENGTH);
  let updatedTerminal: HerdrTerminal;
  try {
    updatedTerminal = await state.nameLabelWriter.writeName(hcAddress, normalizedName);
  } catch (err: unknown) {
    return mapRenameWriteError(agentId, runtime.summary.machineCode, err);
  }
  const reconciledSummary: AgentSummary | undefined = await enqueueWork(async () => {
    if (!(await mergeWrittenLabelIntoBoard(state, hcAddress, ORCA_NAME_LABEL, updatedTerminal))) {
      return undefined;
    }
    return state.publishedByAgentId.get(agentId)?.summary;
  });
  if (reconciledSummary === undefined) {
    return { ok: false, code: "AGENT_NOT_FOUND", agentId };
  }
  state.options.logger.operation("agent_renamed", {
    agentId,
    cleared: normalizedName.length === 0,
  });
  return { ok: true, output: { agent: reconciledSummary } };
}

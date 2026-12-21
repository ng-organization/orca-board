import {
  ListAgentsOutputSchema,
  type ListAgentsOutput,
} from "@orca-board/contract";
import {
  callParsedContractProcedure,
  type CliFetchFn,
  type OrcaClientOptions,
} from "../shared/client.ts";
import type { CliFailure } from "../shared/messages.ts";
import { defaultCliFetch } from "../shared/owner-copy-guard.ts";
import type {
  SideTerminalProbeFn,
  SideTerminalProbeState,
} from "./side-wait.ts";

const MIN_SINGLE_PROBE_TIMEOUT_MS = 200;
const MAX_SINGLE_PROBE_TIMEOUT_MS = 5_000;

export function isSideTerminalAliveInAgentList(
  list: ListAgentsOutput,
  terminalId: string,
): boolean {
  for (const project of list.projects) {
    for (const agent of project.agents) {
      if (agent.terminalId === terminalId || agent.id === terminalId) {
        return agent.status !== "error";
      }
    }
    for (const terminal of project.terminals ?? []) {
      if (terminal.id === terminalId) return true;
    }
  }
  return false;
}

export function computeTerminalProbeTimeoutMs(
  remainingMs: number,
  pollMs: number,
): number {
  const capMs = Math.min(
    Math.max(pollMs * 2, MIN_SINGLE_PROBE_TIMEOUT_MS),
    MAX_SINGLE_PROBE_TIMEOUT_MS,
  );
  return Math.max(1, Math.min(remainingMs, capMs));
}

function raceWithAbortTimer(
  fetchPromise: Promise<Response>,
  timeoutMs: number,
  controller: AbortController,
  onTimeout: () => void,
): Promise<Response> {
  return new Promise<Response>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      onTimeout();
      controller.abort();
      rejectPromise(new DOMException("Side terminal probe timed out", "AbortError"));
    }, Math.max(1, timeoutMs));
    fetchPromise.then(
      (res) => {
        clearTimeout(timer);
        resolvePromise(res);
      },
      (err: unknown) => {
        clearTimeout(timer);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function fetchWithTimeout(
  baseFetch: CliFetchFn,
  request: Request,
  init: RequestInit | undefined,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<Response> {
  const controller = new AbortController();
  const signals: AbortSignal[] = [controller.signal, request.signal];
  if (init?.signal !== undefined && init.signal !== null) {
    signals.push(init.signal);
  }
  const merged = AbortSignal.any(signals);
  const timedRequest = new Request(request, { signal: merged });
  const timedInit = init !== undefined ? { ...init, signal: merged } : { signal: merged };
  const fetchPromise = baseFetch(timedRequest, timedInit);
  return raceWithAbortTimer(fetchPromise, timeoutMs, controller, onTimeout);
}

export function createBackendTerminalProbe(
  clientOptions: OrcaClientOptions,
  terminalId: string,
  pollMs: number,
  onAbort: (failure: CliFailure) => void,
): SideTerminalProbeFn {
  const baseFetch = clientOptions.fetchImpl ?? defaultCliFetch;
  return async (remainingMs: number): Promise<SideTerminalProbeState> => {
    const state = { timedOut: false };
    const probeTimeoutMs = computeTerminalProbeTimeoutMs(remainingMs, pollMs);
    const timedClientOptions: OrcaClientOptions = {
      ...clientOptions,
      fetchImpl: (request, init) =>
        fetchWithTimeout(baseFetch, request, init, probeTimeoutMs, () => {
          state.timedOut = true;
        }),
    };
    const rpcResult = await callParsedContractProcedure(
      timedClientOptions,
      ["agents", "list"],
      undefined,
      ListAgentsOutputSchema,
    );
    if (!rpcResult.ok) {
      if (state.timedOut || rpcResult.failure.envelope.error.retryable) return "alive";
      onAbort(rpcResult.failure);
      return "abort";
    }
    return isSideTerminalAliveInAgentList(rpcResult.data, terminalId) ? "alive" : "stopped";
  };
}

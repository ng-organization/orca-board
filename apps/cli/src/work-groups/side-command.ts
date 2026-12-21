import {
  ListAgentsOutputSchema,
  type ListAgentsOutput,
} from "@orca-board/contract";
import type { GlobalCliFlags } from "../api-definition/arg-router.ts";
import type { BuiltinHandlerContext } from "../builtin-handlers.ts";
import {
  callParsedContractProcedure,
  type CliFetchFn,
  type OrcaClientOptions,
} from "../shared/client.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import { defaultCliFetch } from "../shared/owner-copy-guard.ts";
import {
  formatSideHelp,
  formatSideWaitHelp,
  parseSideCommandArgs,
} from "./side-wait-args.ts";
import {
  waitForSideConclusion,
  type SideReadFileFn,
  type SideStatFileFn,
  type SideTerminalProbeFn,
  type SideTerminalProbeState,
  type WaitForSideConclusionResult,
} from "./side-wait.ts";

export interface SideWaitOutput {
  readonly status: "completed";
  readonly filePath: string;
  readonly marker: string;
  readonly firstLine: string;
  readonly elapsedMs: number;
}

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

export interface ExecuteSideWaitCommandOptions {
  readonly filePath: string;
  readonly marker: string;
  readonly timeoutSeconds: number;
  readonly pollMs: number;
  readonly sinceMs?: number;
  readonly terminalId?: string;
  readonly clientOptions?: OrcaClientOptions;
  readonly probeTerminal?: SideTerminalProbeFn;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly statFile?: SideStatFileFn;
  readonly readFile?: SideReadFileFn;
  readonly translator?: CliTranslator;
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
  return new Promise<Response>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      onTimeout();
      controller.abort();
      rejectPromise(new DOMException("Side terminal probe timed out", "AbortError"));
    }, Math.max(1, timeoutMs));
    baseFetch(timedRequest, timedInit).then(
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

function createBackendTerminalProbe(
  clientOptions: OrcaClientOptions,
  terminalId: string,
  onAbort: (failure: CliFailure) => void,
): SideTerminalProbeFn {
  const baseFetch = clientOptions.fetchImpl ?? defaultCliFetch;
  return async (remainingMs: number): Promise<SideTerminalProbeState> => {
    const state = { timedOut: false };
    const timedClientOptions: OrcaClientOptions = {
      ...clientOptions,
      fetchImpl: (request, init) =>
        fetchWithTimeout(baseFetch, request, init, remainingMs, () => {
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

type SideWaitFailureOutcome = Exclude<
  WaitForSideConclusionResult,
  { readonly status: "completed" } | { readonly status: "aborted" }
>;

function buildSideWaitFailure(
  outcome: SideWaitFailureOutcome,
  options: ExecuteSideWaitCommandOptions,
): CliFailure {
  const translatorOpt =
    options.translator !== undefined ? { translator: options.translator } : {};
  if (outcome.status === "stopped_incomplete") {
    return buildCliFailure({
      code: "TERMINAL_NOT_FOUND",
      params: {
        terminalId: options.terminalId ?? "unknown",
        reason: "stopped_incomplete",
        filePath: outcome.filePath,
        marker: outcome.marker,
        elapsedMs: outcome.elapsedMs,
      },
      retryable: false,
      aiHint: "verify_terminal_id",
      detailKey: CLI_DETAIL_I18N_KEYS.SIDE_WAIT_STOPPED_INCOMPLETE,
      ...translatorOpt,
    });
  }
  if (outcome.status === "read_failed") {
    return {
      ...buildCliFailure({
        code: "INTERNAL_ERROR",
        params: {
          reason: "read_failed",
          filePath: outcome.filePath,
          marker: outcome.marker,
          fsErrorCode: outcome.fsErrorCode,
          elapsedMs: outcome.elapsedMs,
        },
        retryable: false,
        aiHint: "fix_input",
        detailKey: CLI_DETAIL_I18N_KEYS.SIDE_WAIT_READ_FAILED,
        ...translatorOpt,
      }),
      exitCode: CLI_EXIT_CODES.ERROR,
    };
  }
  return buildCliFailure({
    code: "INTERNAL_ERROR",
    params: {
      reason: "timeout",
      filePath: outcome.filePath,
      marker: outcome.marker,
      timeoutSeconds: options.timeoutSeconds,
      elapsedMs: outcome.elapsedMs,
    },
    retryable: true,
    aiHint: "retry_with_backoff",
    detailKey: CLI_DETAIL_I18N_KEYS.SIDE_WAIT_TIMEOUT,
    ...translatorOpt,
  });
}

export async function executeSideWaitCommand(
  options: ExecuteSideWaitCommandOptions,
): Promise<
  | { readonly ok: true; readonly output: SideWaitOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  let abortedFailure: CliFailure | undefined;
  const probeTerminal =
    options.probeTerminal ??
    (options.terminalId !== undefined && options.clientOptions !== undefined
      ? createBackendTerminalProbe(options.clientOptions, options.terminalId, (failure) => {
          abortedFailure = failure;
        })
      : undefined);

  const outcome = await waitForSideConclusion({
    filePath: options.filePath,
    marker: options.marker,
    timeoutMs: options.timeoutSeconds * 1_000,
    pollMs: options.pollMs,
    ...(options.sinceMs !== undefined ? { sinceMs: options.sinceMs } : {}),
    ...(probeTerminal !== undefined ? { probeTerminal } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.statFile !== undefined ? { statFile: options.statFile } : {}),
    ...(options.readFile !== undefined ? { readFile: options.readFile } : {}),
  });

  if (outcome.status === "completed") return { ok: true, output: outcome };
  if (outcome.status === "aborted") {
    return {
      ok: false,
      failure:
        abortedFailure ??
        buildCliFailure({
          code: "INTERNAL_ERROR",
          params: {},
          retryable: false,
          aiHint: "report_internal_error",
          ...(options.translator !== undefined ? { translator: options.translator } : {}),
        }),
    };
  }
  return { ok: false, failure: buildSideWaitFailure(outcome, options) };
}

export async function handleSideBuiltin(
  args: readonly string[],
  globals: GlobalCliFlags,
  contractVersion: string,
  ctx: BuiltinHandlerContext,
): Promise<CliExitCode> {
  const parsed = parseSideCommandArgs(args, ctx.translator, globals.help);
  if (!parsed.ok) return ctx.emitFailure(parsed.failure);
  if (parsed.kind === "help") {
    ctx.writeStdout(formatSideHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.kind === "wait_help") {
    ctx.writeStdout(formatSideWaitHelp(contractVersion, ctx.translator));
    return CLI_EXIT_CODES.OK;
  }
  if (parsed.terminalId === undefined) {
    const out = await executeSideWaitCommand({
      filePath: parsed.filePath,
      marker: parsed.marker,
      timeoutSeconds: parsed.timeoutSeconds,
      pollMs: parsed.pollMs,
      ...(parsed.sinceMs !== undefined ? { sinceMs: parsed.sinceMs } : {}),
      translator: ctx.translator,
    });
    if (!out.ok) return ctx.emitFailure(out.failure);
    ctx.emitJsonStdout(out.output);
    return CLI_EXIT_CODES.OK;
  }
  const terminalId = parsed.terminalId;
  return ctx.runAuthenticated(globals, parsed, contractVersion, async (opts) => {
    const out = await executeSideWaitCommand({
      filePath: parsed.filePath,
      marker: parsed.marker,
      timeoutSeconds: parsed.timeoutSeconds,
      pollMs: parsed.pollMs,
      terminalId,
      ...(parsed.sinceMs !== undefined ? { sinceMs: parsed.sinceMs } : {}),
      clientOptions: opts,
      translator: ctx.translator,
    });
    return out.ok ? { ok: true, data: out.output } : out;
  });
}

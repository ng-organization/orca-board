import {
  MergeWorkGroupInputSchema,
  MergeWorkGroupOutputSchema,
  type WorkGroupMergeStatus,
} from "@orca-board/contract";
import type { GlobalCliFlags } from "../api-definition/arg-router.ts";
import {
  emitCliJson,
  runAuthenticatedCliAction,
  type CliRuntimeDeps,
} from "../runtime-deps.ts";
import { callContractProcedure } from "../shared/client.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";

function shouldExitZeroForMergeStatus(
  status: WorkGroupMergeStatus,
  waitRequested: boolean,
): boolean {
  if (status === "merged") return true;
  if (status === "waiting") return !waitRequested;
  return false;
}

export async function handleWorkGroupMergeCommand(params: {
  readonly deps: CliRuntimeDeps;
  readonly globals: GlobalCliFlags;
  readonly overrides: {
    readonly urlOverride?: string;
    readonly orcaHomeOverride?: string;
  };
  readonly contractVersion: string;
  readonly input: unknown;
}): Promise<CliExitCode> {
  const parsedInput = MergeWorkGroupInputSchema.safeParse(params.input);
  const waitRequested = parsedInput.success ? parsedInput.data.wait : true;
  const captured: { hasData: boolean; data: unknown } = {
    hasData: false,
    data: null,
  };
  const code = await runAuthenticatedCliAction(
    params.deps,
    params.globals,
    params.overrides,
    params.contractVersion,
    async (opts) => {
      const rpcResult = await callContractProcedure(
        opts,
        ["workGroups", "merge"],
        params.input,
      );
      if (!rpcResult.ok) return rpcResult;
      captured.data = rpcResult.data;
      captured.hasData = true;
      return { ok: true, data: rpcResult.data, emitStdout: false };
    },
  );
  if (code !== CLI_EXIT_CODES.OK || !captured.hasData) return code;
  const parsed = MergeWorkGroupOutputSchema.safeParse(captured.data);
  const payload = parsed.success ? parsed.data : captured.data;
  emitCliJson(params.deps.writeStdout, payload);
  if (
    parsed.success &&
    shouldExitZeroForMergeStatus(parsed.data.status, waitRequested)
  ) {
    return CLI_EXIT_CODES.OK;
  }
  return CLI_EXIT_CODES.ERROR;
}

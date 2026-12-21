import {
  StartSideTaskOutputSchema,
  type StartSideTaskInput,
  type StartSideTaskOutput,
} from "@orca-board/contract";
import { callParsedContractProcedure, type OrcaClientOptions } from "../shared/client.ts";
import type { CliFailure } from "../shared/messages.ts";

/** 经鉴权调用 POST /api/side/start，起一个一次性旁活。 */
export async function executeSideStartCommand(
  clientOptions: OrcaClientOptions,
  input: StartSideTaskInput,
): Promise<
  | { readonly ok: true; readonly output: StartSideTaskOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const result = await callParsedContractProcedure(
    clientOptions,
    ["side", "start"],
    input,
    StartSideTaskOutputSchema,
  );
  return result.ok ? { ok: true, output: result.data } : result;
}

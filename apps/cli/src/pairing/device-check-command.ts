import { parseArgs } from "node:util";
import {
  CheckWorkGroupDeviceOutputSchema,
  TargetMachineSchema,
  type AnyContractRouter,
  type BearerToken,
  type CheckWorkGroupDeviceOutput,
  type TargetMachine,
} from "@orca-board/contract";
import type { z } from "zod";
import {
  formatBuiltinCommandHelp,
  invalidOptionFailure,
} from "../api-definition/arg-router.ts";
import {
  callParsedContractProcedure,
  type CliFetchFn,
} from "../shared/client.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";

export interface ExecuteDeviceRpcOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly router: AnyContractRouter;
  readonly apiBaseUrl: string;
  readonly token: BearerToken;
  readonly contractVersion?: string;
  readonly fetchImpl?: CliFetchFn;
  readonly translator?: CliTranslator;
}

export interface TargetFlagSpec<T extends string> {
  readonly flagName: "device-id" | "machine";
  readonly fieldName: "deviceId" | "machine";
  readonly duplicateDetail: string;
  readonly invalidDetail: string;
  readonly schema: z.ZodType<T>;
}

export type ParsedSingleTargetResult<T extends string> =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly target: T;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

function resolveSingleTargetValue<T extends string>(
  flagValue: string | undefined,
  positionals: readonly string[],
  spec: TargetFlagSpec<T>,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly target: T }
  | { readonly ok: false; readonly failure: CliFailure } {
  if (positionals.length > 1) {
    return {
      ok: false,
      failure: invalidOptionFailure(spec.fieldName, "too_many_arguments", translator),
    };
  }
  const posValue = positionals[0];
  if (flagValue !== undefined && posValue !== undefined) {
    return {
      ok: false,
      failure: invalidOptionFailure(spec.fieldName, spec.duplicateDetail, translator),
    };
  }
  const rawValue = flagValue ?? posValue;
  if (rawValue === undefined) {
    return {
      ok: false,
      failure: invalidOptionFailure(
        spec.fieldName,
        "missing_required_value",
        translator,
      ),
    };
  }
  const validated = spec.schema.safeParse(rawValue);
  if (!validated.success) {
    return {
      ok: false,
      failure: invalidOptionFailure(spec.fieldName, spec.invalidDetail, translator),
    };
  }
  return { ok: true, target: validated.data };
}

export function parseSingleTargetCommandArgs<T extends string>(
  args: readonly string[],
  spec: TargetFlagSpec<T>,
  translator?: CliTranslator,
): ParsedSingleTargetResult<T> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        [spec.flagName]: { type: "string" },
        url: { type: "string" },
        "orca-home": { type: "string" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : "parse_error";
    return { ok: false, failure: invalidOptionFailure("args", detail, translator) };
  }
  if (parsed.values["help"] === true) {
    return { ok: true, help: true };
  }
  const flagRaw = parsed.values[spec.flagName];
  const flagValue = typeof flagRaw === "string" ? flagRaw : undefined;
  const resolved = resolveSingleTargetValue(
    flagValue,
    parsed.positionals,
    spec,
    translator,
  );
  if (!resolved.ok) return resolved;
  const urlOverride =
    typeof parsed.values["url"] === "string" ? parsed.values["url"] : undefined;
  const orcaHomeOverride =
    typeof parsed.values["orca-home"] === "string"
      ? parsed.values["orca-home"]
      : undefined;
  return {
    ok: true,
    help: false,
    target: resolved.target,
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function parseDeviceCheckArgs(
  args: readonly string[],
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly kind: "check_help" }
  | {
      readonly ok: true;
      readonly kind: "check";
      readonly machine: TargetMachine;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure } {
  const parsed = parseSingleTargetCommandArgs(
    args,
    {
      flagName: "machine",
      fieldName: "machine",
      duplicateDetail: "duplicate_machine",
      invalidDetail: "invalid_machine",
      schema: TargetMachineSchema,
    },
    translator,
  );
  if (!parsed.ok) return parsed;
  if (parsed.help) return { ok: true, kind: "check_help" };
  return {
    ok: true,
    kind: "check",
    machine: parsed.target,
    ...(parsed.urlOverride !== undefined ? { urlOverride: parsed.urlOverride } : {}),
    ...(parsed.orcaHomeOverride !== undefined
      ? { orcaHomeOverride: parsed.orcaHomeOverride }
      : {}),
  };
}

export function formatDeviceCheckHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "device check <machine>",
    CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_CHECK_SUMMARY,
    [
      `  --machine <machine>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_DEVICE_MACHINE)}`,
      `  --url <url>          ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>    ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

export async function executeDeviceCheckCommand(
  options: ExecuteDeviceRpcOptions & { readonly machine: TargetMachine },
): Promise<
  | { readonly ok: true; readonly output: CheckWorkGroupDeviceOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const rpcResult = await callParsedContractProcedure(
    options,
    ["workGroups", "checkDevice"],
    { machine: options.machine },
    CheckWorkGroupDeviceOutputSchema,
  );
  return rpcResult.ok ? { ok: true, output: rpcResult.data } : rpcResult;
}

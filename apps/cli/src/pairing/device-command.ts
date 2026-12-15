import { parseArgs } from "node:util";
import {
  DeviceIdSchema,
  ListDevicesOutputSchema,
  RevokeDeviceOutputSchema,
  type AnyContractRouter,
  type BearerToken,
  type DeviceId,
  type ListDevicesOutput,
  type RevokeDeviceOutput,
} from "@orca-board/contract";
import type { z } from "zod";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import {
  formatBuiltinCommandHelp,
  invalidOptionFailure,
  parseStrictStringFlags,
} from "../api-definition/arg-router.ts";
import {
  callParsedContractProcedure,
  type CliFetchFn,
} from "../shared/client.ts";

export type DeviceCommandArgsResult =
  | { readonly ok: true; readonly kind: "help" }
  | { readonly ok: true; readonly kind: "ls_help" }
  | { readonly ok: true; readonly kind: "revoke_help" }
  | {
      readonly ok: true;
      readonly kind: "ls";
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | {
      readonly ok: true;
      readonly kind: "revoke";
      readonly deviceId: DeviceId;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

function resolveRevokeDeviceId(
  flagId: string | undefined,
  positionals: readonly string[],
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly deviceId: DeviceId }
  | { readonly ok: false; readonly failure: CliFailure } {
  if (positionals.length > 1) {
    return {
      ok: false,
      failure: invalidOptionFailure("deviceId", "too_many_arguments", translator),
    };
  }
  const posId = positionals[0];
  if (flagId !== undefined && posId !== undefined) {
    return {
      ok: false,
      failure: invalidOptionFailure("deviceId", "duplicate_device_id", translator),
    };
  }
  const rawId = flagId ?? posId;
  if (rawId === undefined) {
    return {
      ok: false,
      failure: invalidOptionFailure("deviceId", "missing_required_value", translator),
    };
  }
  const validated = DeviceIdSchema.safeParse(rawId);
  if (!validated.success) {
    return {
      ok: false,
      failure: invalidOptionFailure("deviceId", "invalid_device_id", translator),
    };
  }
  return { ok: true, deviceId: validated.data };
}

function parseRevokeArgs(
  args: readonly string[],
  translator?: CliTranslator,
): DeviceCommandArgsResult {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        "device-id": { type: "string" },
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
    return { ok: true, kind: "revoke_help" };
  }
  const flagId =
    typeof parsed.values["device-id"] === "string"
      ? parsed.values["device-id"]
      : undefined;
  const resolvedId = resolveRevokeDeviceId(flagId, parsed.positionals, translator);
  if (!resolvedId.ok) return resolvedId;
  const urlOverride =
    typeof parsed.values["url"] === "string" ? parsed.values["url"] : undefined;
  const orcaHomeOverride =
    typeof parsed.values["orca-home"] === "string"
      ? parsed.values["orca-home"]
      : undefined;
  return {
    ok: true,
    kind: "revoke",
    deviceId: resolvedId.deviceId,
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function parseDeviceCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
): DeviceCommandArgsResult {
  const first = args[0];
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    return { ok: true, kind: "help" };
  }
  if (first === "ls" || first === "list") {
    const parsed = parseStrictStringFlags(args.slice(1), ["url", "orca-home"], translator);
    if (!parsed.ok) return parsed;
    if (parsed.help) return { ok: true, kind: "ls_help" };
    const urlOverride = parsed.values["url"];
    const orcaHomeOverride = parsed.values["orca-home"];
    return {
      ok: true,
      kind: "ls",
      ...(urlOverride !== undefined ? { urlOverride } : {}),
      ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    };
  }
  if (first === "revoke") {
    return parseRevokeArgs(args.slice(1), translator);
  }
  return {
    ok: false,
    failure: buildCliFailure({
      code: "INVALID_INPUT",
      params: { command: `device ${first}` },
      retryable: false,
      aiHint: "fix_input",
      detailKey: CLI_DETAIL_I18N_KEYS.UNKNOWN_COMMAND,
      ...(translator !== undefined ? { translator } : {}),
    }),
  };
}

export function formatDeviceHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return `${[
    `orca device (${contractVersion})`,
    translator(CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_SUMMARY),
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.SUBCOMMANDS_HEADING)}:`,
    `  ls      ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_LS_SUMMARY)}`,
    `  revoke  ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_REVOKE_SUMMARY)}`,
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.OPTIONS_HEADING)}:`,
    `  -h, --help         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_COMMAND_HELP)}`,
  ].join("\n")}\n`;
}

export function formatDeviceLsHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "device ls",
    CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_LS_SUMMARY,
    [
      `  --url <url>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

export function formatDeviceRevokeHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "device revoke <device-id>",
    CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_REVOKE_SUMMARY,
    [
      `  --device-id <id>   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_DEVICE_ID)}`,
      `  --url <url>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

export interface ExecuteDeviceRpcOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly router: AnyContractRouter;
  readonly apiBaseUrl: string;
  readonly token: BearerToken;
  readonly contractVersion?: string;
  readonly fetchImpl?: CliFetchFn;
  readonly translator?: CliTranslator;
}

async function callDeviceProcedure<T>(
  options: ExecuteDeviceRpcOptions,
  action: "list" | "revoke",
  input: unknown,
  outputSchema: z.ZodType<T>,
): Promise<
  | { readonly ok: true; readonly output: T }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const rpcResult = await callParsedContractProcedure(
    options,
    ["devices", action],
    input,
    outputSchema,
  );
  return rpcResult.ok ? { ok: true, output: rpcResult.data } : rpcResult;
}

export function executeDeviceListCommand(
  options: ExecuteDeviceRpcOptions,
): Promise<
  | { readonly ok: true; readonly output: ListDevicesOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  return callDeviceProcedure(options, "list", undefined, ListDevicesOutputSchema);
}

export function executeDeviceRevokeCommand(
  options: ExecuteDeviceRpcOptions & { readonly deviceId: DeviceId },
): Promise<
  | { readonly ok: true; readonly output: RevokeDeviceOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  return callDeviceProcedure(
    options,
    "revoke",
    { deviceId: options.deviceId },
    RevokeDeviceOutputSchema,
  );
}

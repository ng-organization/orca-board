import {
  DeviceIdSchema,
  ListDevicesOutputSchema,
  RevokeDeviceOutputSchema,
  type DeviceId,
  type ListDevicesOutput,
  type RevokeDeviceOutput,
  type TargetMachine,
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
  parseStrictStringFlags,
} from "../api-definition/arg-router.ts";
import { callParsedContractProcedure } from "../shared/client.ts";
import {
  executeDeviceCheckCommand,
  formatDeviceCheckHelp,
  parseDeviceCheckArgs,
  parseSingleTargetCommandArgs,
  type ExecuteDeviceRpcOptions,
} from "./device-check-command.ts";

export {
  executeDeviceCheckCommand,
  formatDeviceCheckHelp,
  type ExecuteDeviceRpcOptions,
};

export type DeviceCommandArgsResult =
  | { readonly ok: true; readonly kind: "help" }
  | { readonly ok: true; readonly kind: "ls_help" }
  | { readonly ok: true; readonly kind: "revoke_help" }
  | { readonly ok: true; readonly kind: "check_help" }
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
  | {
      readonly ok: true;
      readonly kind: "check";
      readonly machine: TargetMachine;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

function parseRevokeArgs(
  args: readonly string[],
  translator?: CliTranslator,
): DeviceCommandArgsResult {
  const parsed = parseSingleTargetCommandArgs(
    args,
    {
      flagName: "device-id",
      fieldName: "deviceId",
      duplicateDetail: "duplicate_device_id",
      invalidDetail: "invalid_device_id",
      schema: DeviceIdSchema,
    },
    translator,
  );
  if (!parsed.ok) return parsed;
  if (parsed.help) return { ok: true, kind: "revoke_help" };
  return {
    ok: true,
    kind: "revoke",
    deviceId: parsed.target,
    ...(parsed.urlOverride !== undefined ? { urlOverride: parsed.urlOverride } : {}),
    ...(parsed.orcaHomeOverride !== undefined
      ? { orcaHomeOverride: parsed.orcaHomeOverride }
      : {}),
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
  if (first === "check") {
    return parseDeviceCheckArgs(args.slice(1), translator);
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
    `  check   ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_CHECK_SUMMARY)}`,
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

import {
  CreatePairingOutputSchema,
  DeviceNameSchema,
  formatPairingShortCode,
  type AnyContractRouter,
  type BearerToken,
  type CreatePairingOutput,
  type DeviceName,
  type PairingShortCode,
} from "@orca-board/contract";
import {
  formatBuiltinCommandHelp,
  invalidOptionFailure,
  parseStrictStringFlags,
} from "../api-definition/arg-router.ts";
import {
  callParsedContractProcedure,
  type CliFetchFn,
} from "../shared/client.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import { buildBoardOpenUrl } from "./open-command.ts";
import {
  renderTerminalQrCode,
  type PairingScreenExitReason,
  type PairingScreenSession,
} from "./qr.ts";
import {
  checkTailscaleSetup,
  type TailscaleCommandRunner,
} from "./tailscale.ts";
import { buildTailscaleNotReadyFailure } from "./tailscale-command.ts";

export type PairCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly deviceName?: DeviceName;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

export function parsePairCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
): PairCommandArgsResult {
  const parsed = parseStrictStringFlags(
    args,
    ["name", "url", "orca-home"],
    translator,
  );
  if (!parsed.ok || parsed.help) {
    return parsed;
  }
  const rawName = parsed.values["name"];
  let deviceName: DeviceName | undefined;
  if (rawName !== undefined) {
    const validated = DeviceNameSchema.safeParse(rawName);
    if (!validated.success) {
      return {
        ok: false,
        failure: invalidOptionFailure("name", "invalid_device_name", translator),
      };
    }
    deviceName = validated.data;
  }
  const urlOverride = parsed.values["url"];
  const orcaHomeOverride = parsed.values["orca-home"];
  return {
    ok: true,
    help: false,
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function formatPairHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "pair",
    CLI_DETAIL_I18N_KEYS.COMMAND_PAIR_SUMMARY,
    [
      `  --name <name>      ${translator(CLI_DETAIL_I18N_KEYS.OPTION_DEVICE_NAME)}`,
      `  --url <url>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

export function formatPairingScreenContent(params: {
  readonly pairingUrl: string;
  readonly boardUrl: string;
  readonly shortCode: PairingShortCode;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly translator?: CliTranslator;
}): string {
  const translate = params.translator ?? defaultCliTranslator;
  const qrBlock = renderTerminalQrCode(params.pairingUrl);
  const groupedShortCode = formatPairingShortCode(params.shortCode);
  return [
    translate(CLI_DETAIL_I18N_KEYS.PAIR_SCREEN_TITLE),
    "",
    qrBlock,
    "",
    translate(CLI_DETAIL_I18N_KEYS.PAIR_SHORT_CODE_LABEL, {
      shortCode: groupedShortCode,
    }),
    translate(CLI_DETAIL_I18N_KEYS.PAIR_BOARD_URL_LABEL, {
      boardUrl: params.boardUrl,
    }),
    translate(CLI_DETAIL_I18N_KEYS.PAIR_EXPIRES_LABEL, {
      ttlSeconds: params.ttlSeconds,
      expiresAt: params.expiresAt,
    }),
    "",
    translate(CLI_DETAIL_I18N_KEYS.PAIR_SCAN_HINT),
    translate(CLI_DETAIL_I18N_KEYS.PAIR_EXIT_HINT),
  ].join("\n");
}

export interface ExecutePairCommandOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly router: AnyContractRouter;
  readonly apiBaseUrl: string;
  readonly backendPort: number;
  readonly token: BearerToken;
  readonly deviceName?: DeviceName;
  readonly extraHomeDirs?: readonly string[];
  readonly contractVersion?: string;
  readonly fetchImpl?: CliFetchFn;
  readonly runTailscaleCommand?: TailscaleCommandRunner;
  readonly pairingScreen: PairingScreenSession;
  readonly translator?: CliTranslator;
}

export interface PairCommandOutcome {
  readonly exitReason: PairingScreenExitReason;
}

export function checkPairTtyGuard(
  pairingScreen: PairingScreenSession,
  translator?: CliTranslator,
): CliFailure | null {
  if (pairingScreen.isInteractiveTty()) {
    return null;
  }
  return buildCliFailure({
    code: "INVALID_INPUT",
    params: {},
    retryable: false,
    aiHint: "fix_input",
    detailKey: CLI_DETAIL_I18N_KEYS.PAIR_REQUIRES_TTY,
    ...(translator !== undefined ? { translator } : {}),
  });
}

function requestPairingSession(
  options: ExecutePairCommandOptions,
): Promise<
  | { readonly ok: true; readonly data: CreatePairingOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const payload = options.deviceName !== undefined ? { deviceName: options.deviceName } : {};
  return callParsedContractProcedure(
    options,
    ["pairing", "create"],
    payload,
    CreatePairingOutputSchema,
  );
}

export async function executePairCommand(
  options: ExecutePairCommandOptions,
): Promise<
  | { readonly ok: true; readonly outcome: PairCommandOutcome }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const preconditionError = checkPairTtyGuard(
    options.pairingScreen,
    options.translator,
  );
  if (preconditionError !== null) {
    return { ok: false, failure: preconditionError };
  }

  const tsReport = await checkTailscaleSetup({
    backendPort: options.backendPort,
    ...(options.runTailscaleCommand !== undefined
      ? { runCommand: options.runTailscaleCommand }
      : {}),
    ...(options.extraHomeDirs !== undefined
      ? { extraHomeDirs: options.extraHomeDirs }
      : {}),
    ...(options.translator !== undefined ? { translator: options.translator } : {}),
  });
  if (!tsReport.ready || tsReport.boardUrl === null) {
    return {
      ok: false,
      failure: buildTailscaleNotReadyFailure(tsReport, options.translator),
    };
  }

  const pairing = await requestPairingSession(options);
  if (!pairing.ok) return pairing;

  const content = formatPairingScreenContent({
    pairingUrl: buildBoardOpenUrl(tsReport.boardUrl, pairing.data.code),
    boardUrl: tsReport.boardUrl,
    shortCode: pairing.data.shortCode,
    expiresAt: pairing.data.expiresAt,
    ttlSeconds: pairing.data.ttlSeconds,
    ...(options.translator !== undefined ? { translator: options.translator } : {}),
  });
  const shown = await options.pairingScreen.show({
    content,
    timeoutMs: pairing.data.ttlSeconds * 1000,
  });
  return { ok: true, outcome: { exitReason: shown.reason } };
}

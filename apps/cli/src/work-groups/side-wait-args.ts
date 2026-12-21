import { parseArgs } from "node:util";
import {
  formatBuiltinCommandHelp,
  invalidOptionFailure,
} from "../api-definition/arg-router.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import { parseSideStartArgs, type SideStartArgsResult } from "./side-start-args.ts";
import {
  DEFAULT_SIDE_CONCLUSION_MARKER,
  DEFAULT_SIDE_WAIT_POLL_MS,
  DEFAULT_SIDE_WAIT_TIMEOUT_SECONDS,
} from "./side-wait.ts";

const MAX_TIMEOUT_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);
const MAX_POLL_MS = 600_000;

export type SideCommandArgsResult =
  | Exclude<SideStartArgsResult, { readonly ok: false }>
  | { readonly ok: true; readonly kind: "help" }
  | { readonly ok: true; readonly kind: "wait_help" }
  | {
      readonly ok: true;
      readonly kind: "wait";
      readonly filePath: string;
      readonly marker: string;
      readonly timeoutSeconds: number;
      readonly pollMs: number;
      readonly terminalId?: string;
      readonly sinceMs?: number;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

type ParsedFlagMap = Readonly<
  Record<string, string | boolean | (string | boolean)[] | undefined>
>;

function readStringFlag(values: ParsedFlagMap, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function parseIntOption(
  raw: string,
  field: string,
  minValue: number,
  maxValue: number,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly failure: CliFailure } {
  const trimmed = raw.trim();
  const pattern = minValue >= 1 ? /^[1-9]\d*$/u : /^\d+$/u;
  if (!pattern.test(trimmed)) {
    const detail = minValue >= 1 ? "expected_positive_integer" : "expected_non_negative_integer";
    return { ok: false, failure: invalidOptionFailure(field, detail, translator) };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < minValue || parsed > maxValue) {
    return { ok: false, failure: invalidOptionFailure(field, "out_of_range", translator) };
  }
  return { ok: true, value: parsed };
}

function resolveFilePathArg(
  flagValue: string | undefined,
  positionals: readonly string[],
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly failure: CliFailure } {
  if (positionals.length > 1) {
    return { ok: false, failure: invalidOptionFailure("file", "too_many_arguments", translator) };
  }
  const positional = positionals[0];
  if (flagValue !== undefined && positional !== undefined) {
    return { ok: false, failure: invalidOptionFailure("file", "duplicate_file", translator) };
  }
  const rawPath = flagValue ?? positional;
  if (rawPath === undefined || rawPath.trim().length === 0) {
    return { ok: false, failure: invalidOptionFailure("file", "missing_required_value", translator) };
  }
  return { ok: true, filePath: rawPath };
}

function parseWaitTimingOptions(
  values: ParsedFlagMap,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly timeoutSeconds: number; readonly pollMs: number; readonly sinceMs?: number }
  | { readonly ok: false; readonly failure: CliFailure } {
  const rawTimeout = readStringFlag(values, "timeout-seconds");
  let timeoutSeconds = DEFAULT_SIDE_WAIT_TIMEOUT_SECONDS;
  if (rawTimeout !== undefined) {
    const res = parseIntOption(rawTimeout, "timeout-seconds", 1, MAX_TIMEOUT_SECONDS, translator);
    if (!res.ok) return res;
    timeoutSeconds = res.value;
  }

  const rawPoll = readStringFlag(values, "poll-ms");
  let pollMs = DEFAULT_SIDE_WAIT_POLL_MS;
  if (rawPoll !== undefined) {
    const res = parseIntOption(rawPoll, "poll-ms", 1, MAX_POLL_MS, translator);
    if (!res.ok) return res;
    pollMs = res.value;
  }

  const rawSince = readStringFlag(values, "since-ms");
  if (rawSince === undefined) {
    return { ok: true, timeoutSeconds, pollMs };
  }
  const sinceRes = parseIntOption(rawSince, "since-ms", 0, Number.MAX_SAFE_INTEGER, translator);
  if (!sinceRes.ok) return sinceRes;

  return { ok: true, timeoutSeconds, pollMs, sinceMs: sinceRes.value };
}

function parseRawSideWaitFlags(
  args: readonly string[],
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly parsed: ReturnType<typeof parseArgs> }
  | { readonly ok: false; readonly failure: CliFailure } {
  try {
    const parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        file: { type: "string" },
        marker: { type: "string" },
        "timeout-seconds": { type: "string" },
        "poll-ms": { type: "string" },
        "terminal-id": { type: "string" },
        "since-ms": { type: "string" },
        url: { type: "string" },
        "orca-home": { type: "string" },
      },
      strict: true,
      allowPositionals: true,
    });
    return { ok: true, parsed };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : "parse_error";
    return { ok: false, failure: invalidOptionFailure("args", detail, translator) };
  }
}

function parseSideWaitArgs(
  args: readonly string[],
  globalHelp: boolean,
  translator?: CliTranslator,
): SideCommandArgsResult {
  if (globalHelp) return { ok: true, kind: "wait_help" };
  const raw = parseRawSideWaitFlags(args, translator);
  if (!raw.ok) return raw;
  const { parsed } = raw;
  if (parsed.values["help"] === true) return { ok: true, kind: "wait_help" };

  const fileRes = resolveFilePathArg(
    readStringFlag(parsed.values, "file"),
    parsed.positionals,
    translator,
  );
  if (!fileRes.ok) return fileRes;

  const rawMarker = readStringFlag(parsed.values, "marker");
  const marker = rawMarker === undefined ? DEFAULT_SIDE_CONCLUSION_MARKER : rawMarker.trim();
  if (marker.length === 0) {
    return { ok: false, failure: invalidOptionFailure("marker", "empty_value", translator) };
  }

  const timing = parseWaitTimingOptions(parsed.values, translator);
  if (!timing.ok) return timing;

  const rawTerminalId = readStringFlag(parsed.values, "terminal-id");
  if (rawTerminalId !== undefined && rawTerminalId.trim().length === 0) {
    return {
      ok: false,
      failure: invalidOptionFailure("terminal-id", "empty_value", translator),
    };
  }
  const terminalId = rawTerminalId?.trim();
  const urlOverride = readStringFlag(parsed.values, "url");
  const orcaHomeOverride = readStringFlag(parsed.values, "orca-home");

  return {
    ok: true,
    kind: "wait",
    filePath: fileRes.filePath,
    marker,
    timeoutSeconds: timing.timeoutSeconds,
    pollMs: timing.pollMs,
    ...(timing.sinceMs !== undefined ? { sinceMs: timing.sinceMs } : {}),
    ...(terminalId !== undefined ? { terminalId } : {}),
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function parseSideCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
  globalHelp = false,
): SideCommandArgsResult {
  const first = args[0];
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    return { ok: true, kind: "help" };
  }
  if (first === "start") {
    return parseSideStartArgs(args.slice(1), globalHelp, translator);
  }
  if (first === "wait") {
    return parseSideWaitArgs(args.slice(1), globalHelp, translator);
  }
  return {
    ok: false,
    failure: buildCliFailure({
      code: "INVALID_INPUT",
      params: { command: `side ${first}` },
      retryable: false,
      aiHint: "fix_input",
      detailKey: CLI_DETAIL_I18N_KEYS.UNKNOWN_COMMAND,
      ...(translator !== undefined ? { translator } : {}),
    }),
  };
}

export function formatSideHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return `${[
    `orca side (${contractVersion})`,
    translator(CLI_DETAIL_I18N_KEYS.COMMAND_SIDE_SUMMARY),
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.SUBCOMMANDS_HEADING)}:`,
    `  start ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_SIDE_START_SUMMARY)}`,
    `  wait  ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_SIDE_WAIT_SUMMARY)}`,
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.OPTIONS_HEADING)}:`,
    `  -h, --help         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_COMMAND_HELP)}`,
  ].join("\n")}\n`;
}

export function formatSideWaitHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "side wait <filePath>",
    CLI_DETAIL_I18N_KEYS.COMMAND_SIDE_WAIT_SUMMARY,
    [
      `  --file <path>              ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIDE_FILE)}`,
      `  --marker <text>            ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIDE_MARKER, { marker: DEFAULT_SIDE_CONCLUSION_MARKER })}`,
      `  --timeout-seconds <sec>    ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIDE_TIMEOUT_SECONDS, { timeoutSeconds: DEFAULT_SIDE_WAIT_TIMEOUT_SECONDS })}`,
      `  --poll-ms <ms>             ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIDE_POLL_MS, { pollMs: DEFAULT_SIDE_WAIT_POLL_MS })}`,
      `  --terminal-id <id>         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIDE_TERMINAL_ID)}`,
      `  --since-ms <ms>            ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SIDE_SINCE_MS)}`,
      `  --url <url>                ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>          ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}

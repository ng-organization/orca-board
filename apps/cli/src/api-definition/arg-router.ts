import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { GeneratedCommandSpec } from "./generator.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliDetailKey,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";

export interface GlobalCliFlags {
  readonly help: boolean;
  readonly version: boolean;
  readonly url?: string;
  readonly orcaHome?: string;
}

const BUILTIN_COMMAND_NAMES = [
  "open", "serve", "service", "pair", "device", "tailscale",
  "run", "side", "setup", "doctor", "upgrade", "uninstall",
] as const;

export type BuiltinCommandName = (typeof BUILTIN_COMMAND_NAMES)[number];

const BUILTIN_COMMAND_SET: ReadonlySet<string> = new Set(BUILTIN_COMMAND_NAMES);

function isBuiltinCommandName(value: string): value is BuiltinCommandName {
  return BUILTIN_COMMAND_SET.has(value);
}

export type MatchedCommand =
  | { readonly kind: "root_help" }
  | { readonly kind: "version" }
  | {
      readonly kind: "builtin";
      readonly name: BuiltinCommandName;
      readonly args: readonly string[];
      readonly globals: GlobalCliFlags;
    }
  | {
      readonly kind: "generated";
      readonly command: GeneratedCommandSpec;
      readonly args: readonly string[];
      readonly globals: GlobalCliFlags;
    };

export type RouteArgvResult =
  | { readonly ok: true; readonly match: MatchedCommand }
  | { readonly ok: false; readonly failure: CliFailure };

export function invalidOptionFailure(
  field: string,
  detail: string,
  translator?: CliTranslator,
): CliFailure {
  return buildCliFailure({
    code: "INVALID_INPUT",
    params: { field, detail },
    retryable: false,
    aiHint: "fix_input",
    detailKey: CLI_DETAIL_I18N_KEYS.INVALID_OPTION,
    ...(translator !== undefined ? { translator } : {}),
  });
}

function unknownCommandFailure(
  command: string,
  translator?: CliTranslator,
): CliFailure {
  return buildCliFailure({
    code: "INVALID_INPUT",
    params: { command },
    retryable: false,
    aiHint: "fix_input",
    detailKey: CLI_DETAIL_I18N_KEYS.UNKNOWN_COMMAND,
    ...(translator !== undefined ? { translator } : {}),
  });
}

interface GlobalPrefixState {
  help: boolean;
  version: boolean;
  url: string | undefined;
  orcaHome: string | undefined;
}

function consumeSingleGlobalFlag(
  argv: readonly string[],
  idx: number,
  state: GlobalPrefixState,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly step: number }
  | { readonly ok: false; readonly failure: CliFailure } {
  const token = argv[idx];
  if (token === "-h" || token === "--help") {
    state.help = true;
    return { ok: true, step: 1 };
  }
  if (token === "-v" || token === "--version") {
    state.version = true;
    return { ok: true, step: 1 };
  }
  if (token === "--url" || token === "--orca-home") {
    const value = argv[idx + 1];
    if (value === undefined || value.startsWith("-")) {
      return {
        ok: false,
        failure: invalidOptionFailure(token.slice(2), "missing_value", translator),
      };
    }
    if (token === "--url") {
      state.url = value;
    } else {
      state.orcaHome = value;
    }
    return { ok: true, step: 2 };
  }
  return {
    ok: false,
    failure: invalidOptionFailure(
      token ?? "",
      "unknown_global_option",
      translator,
    ),
  };
}

function consumeGlobalPrefix(
  argv: readonly string[],
  translator?: CliTranslator,
):
  | {
      readonly ok: true;
      readonly globals: GlobalCliFlags;
      readonly rest: readonly string[];
    }
  | { readonly ok: false; readonly failure: CliFailure } {
  const state: GlobalPrefixState = {
    help: false,
    version: false,
    url: undefined,
    orcaHome: undefined,
  };
  let idx = 0;
  while (idx < argv.length) {
    const token = argv[idx];
    if (token === undefined || !token.startsWith("-")) {
      break;
    }
    const result = consumeSingleGlobalFlag(argv, idx, state, translator);
    if (!result.ok) {
      return result;
    }
    idx += result.step;
  }
  return {
    ok: true,
    globals: {
      help: state.help,
      version: state.version,
      ...(state.url !== undefined ? { url: state.url } : {}),
      ...(state.orcaHome !== undefined ? { orcaHome: state.orcaHome } : {}),
    },
    rest: argv.slice(idx),
  };
}

function matchPathPrefix(
  tokens: readonly string[],
  target: readonly string[],
): boolean {
  if (tokens.length < target.length) {
    return false;
  }
  for (let i = 0; i < target.length; i += 1) {
    if (tokens[i] !== target[i]) {
      return false;
    }
  }
  return true;
}

function findGeneratedCommandMatch(
  tokens: readonly string[],
  commands: readonly GeneratedCommandSpec[],
): { readonly command: GeneratedCommandSpec; readonly consumed: number } | null {
  let best: {
    readonly command: GeneratedCommandSpec;
    readonly consumed: number;
  } | null = null;
  for (const command of commands) {
    const candidates: readonly (readonly string[])[] = [
      command.commandPath,
      ...command.aliases,
    ];
    for (const candidate of candidates) {
      if (
        matchPathPrefix(tokens, candidate) &&
        (best === null || candidate.length > best.consumed)
      ) {
        best = { command, consumed: candidate.length };
      }
    }
  }
  return best;
}

export function routeCliArgv(
  argv: readonly string[],
  commands: readonly GeneratedCommandSpec[],
  translator?: CliTranslator,
): RouteArgvResult {
  const prefix = consumeGlobalPrefix(argv, translator);
  if (!prefix.ok) {
    return prefix;
  }
  const { globals, rest } = prefix;
  if (globals.version && rest.length === 0) {
    return { ok: true, match: { kind: "version" } };
  }
  if (globals.help && rest.length === 0) {
    return { ok: true, match: { kind: "root_help" } };
  }
  const first = rest[0];
  if (first === undefined || first === "help") {
    return { ok: true, match: { kind: "root_help" } };
  }
  if (isBuiltinCommandName(first)) {
    return { ok: true, match: { kind: "builtin", name: first, args: rest.slice(1), globals } };
  }
  const matched = findGeneratedCommandMatch(rest, commands);
  if (matched !== null) {
    return {
      ok: true,
      match: {
        kind: "generated",
        command: matched.command,
        args: rest.slice(matched.consumed),
        globals,
      },
    };
  }
  const nonFlags = rest.filter((t) => !t.startsWith("-")).join(" ");
  const unknownName = nonFlags.length > 0 ? nonFlags : first;
  return {
    ok: false,
    failure: unknownCommandFailure(unknownName, translator),
  };
}

export type ParsedStrictFlagsResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly values: Readonly<Record<string, string | undefined>>;
    }
  | { readonly ok: false; readonly failure: CliFailure };

export function parseStrictStringFlags(
  args: readonly string[],
  flagNames: readonly string[],
  translator?: CliTranslator,
): ParsedStrictFlagsResult {
  const options: ParseArgsOptionsConfig = {
    help: { type: "boolean", short: "h" },
  };
  for (const name of flagNames) {
    options[name] = { type: "string" };
  }
  try {
    const parsed = parseArgs({
      args: [...args],
      options,
      strict: true,
      allowPositionals: false,
    });
    if (parsed.values["help"] === true) {
      return { ok: true, help: true };
    }
    const values: Record<string, string | undefined> = {};
    for (const name of flagNames) {
      const val = parsed.values[name];
      values[name] = typeof val === "string" ? val : undefined;
    }
    return { ok: true, help: false, values };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : "parse_error";
    return {
      ok: false,
      failure: invalidOptionFailure("args", detail, translator),
    };
  }
}

export function formatBuiltinCommandHelp(
  name: string,
  summaryKey: CliDetailKey,
  optionLines: readonly string[],
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return `${[
    `orca ${name} (${contractVersion})`,
    translator(summaryKey),
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.OPTIONS_HEADING)}:`,
    ...optionLines,
    `  -h, --help         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_COMMAND_HELP)}`,
  ].join("\n")}\n`;
}

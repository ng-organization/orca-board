import {
  ProcedureAccessSchema,
  ProcedureCliSchema,
  contractParts,
  listContractProcedures,
  type AnyContractRouter,
  type IdentityKind,
} from "@orca-board/contract";
import { z } from "zod";
import {
  CLI_DETAIL_I18N_KEYS,
  PROCEDURE_SUMMARY_I18N_KEYS,
  defaultCliTranslator,
  type CliTranslator,
} from "../shared/messages.ts";
import { collectPartAliases, collectPartSummaryKeys } from "./contract-part-cli-text.ts";
import {
  camelToKebab,
  extractOptionsFromInputSchema,
  readRecordField,
  type CliOptionKind,
  type CliOptionSpec,
} from "./schema-options.ts";

export {
  camelToKebab,
  extractOptionsFromInputSchema,
  type CliOptionKind,
  type CliOptionSpec,
};

export interface GeneratedCommandSpec {
  readonly keyPath: string;
  readonly pathSegments: readonly string[];
  readonly commandPath: readonly string[];
  readonly aliases: readonly (readonly string[])[];
  readonly summary: string;
  readonly description: string;
  readonly method: string;
  readonly httpPath: string;
  readonly allowedIdentities: readonly IdentityKind[];
  readonly inputSchema: z.ZodType | null;
  readonly options: readonly CliOptionSpec[];
}

export interface GenerateCliOptions {
  readonly aliases?: Readonly<Record<string, readonly (readonly string[])[]>>;
}

export const DEFAULT_CLI_ALIASES: Readonly<
  Record<string, readonly (readonly string[])[]>
> = {
  "agents.list": [["ls"]],
  "questions.register": [["ask"]],
  "workGroups.start": [["work-group", "start"]],
  "workGroups.list": [["work-group", "list"]],
  "workGroups.get": [["work-group", "get"]],
  "workGroups.checkDevice": [["work-group", "check-device"]],
  "workGroups.spawn": [["work-group", "spawn"]],
  "workGroups.report": [["work-group", "report"]],
  "workGroups.setQueue": [["work-groups", "queue"], ["work-group", "queue"]],
  "workGroups.wait": [["work-group", "wait"]],
  "workGroups.waitAll": [["work-group", "wait-all"]],
  "workGroups.disband": [["work-group", "disband"]],
  "workGroups.merge": [["work-group", "merge"]],
  "workGroups.dispatch": [["work-group", "dispatch"]],
  "workGroups.reportDispatch": [["work-group", "report-dispatch"]],
  ...collectPartAliases(contractParts),
};

const PART_SUMMARY_I18N_KEYS = collectPartSummaryKeys(contractParts);

function registerPathOrThrow(
  seenPaths: Set<string>,
  tokens: readonly string[],
  source: string,
): void {
  const joined = tokens.join(" ");
  if (seenPaths.has(joined)) {
    throw new Error(`Duplicate CLI command path "${joined}" for ${source}`);
  }
  seenPaths.add(joined);
}

function isOwnerOnlyIdentities(
  allowedIdentities: readonly IdentityKind[],
): boolean {
  return allowedIdentities.length === 1 && allowedIdentities[0] === "owner";
}

export function generateCliCommands(
  router: AnyContractRouter,
  options?: GenerateCliOptions,
): readonly GeneratedCommandSpec[] {
  const aliasMap = options?.aliases ?? {};
  const commands: GeneratedCommandSpec[] = [];
  const seenPaths = new Set<string>([
    "open", "serve", "service", "pair", "device", "tailscale", "run", "side", "setup", "doctor", "upgrade", "uninstall", "help",
  ]);

  for (const entry of listContractProcedures(router)) {
    const def = entry.procedure["~orpc"];
    const meta: unknown = def.meta;
    const parsedCli = ProcedureCliSchema.safeParse(readRecordField(meta, "cli"));
    if (!parsedCli.success) {
      continue;
    }
    const parsedAccess = ProcedureAccessSchema.safeParse(
      readRecordField(meta, "access"),
    );
    if (!parsedAccess.success || parsedAccess.data.auth !== "bearer") {
      continue;
    }
    const exposeAsAiCommand = parsedCli.data.exposeToAiCli;
    const exposeAsOwnerCommand =
      parsedCli.data.exposeToOwnerCli &&
      isOwnerOnlyIdentities(parsedAccess.data.allowedIdentities);
    if (!exposeAsAiCommand && !exposeAsOwnerCommand) {
      continue;
    }
    const pathSegments = entry.keyPath.split(".");
    const commandPath = pathSegments.map(camelToKebab);
    registerPathOrThrow(seenPaths, commandPath, entry.keyPath);

    const aliases = aliasMap[entry.keyPath] ?? [];
    for (const alias of aliases) {
      registerPathOrThrow(seenPaths, alias, `${entry.keyPath} alias`);
    }

    const inputSchema =
      def.inputSchema instanceof z.ZodType ? def.inputSchema : null;
    commands.push({
      keyPath: entry.keyPath,
      pathSegments,
      commandPath,
      aliases,
      summary: def.route.summary ?? entry.keyPath,
      description: def.route.description ?? "",
      method: def.route.method ?? "POST",
      httpPath: def.route.path ?? "/",
      allowedIdentities: parsedAccess.data.allowedIdentities,
      inputSchema,
      options: extractOptionsFromInputSchema(inputSchema),
    });
  }

  return commands;
}

function translateCommandSummary(
  cmd: GeneratedCommandSpec,
  translator: CliTranslator,
): string {
  const summaryKey = PROCEDURE_SUMMARY_I18N_KEYS[cmd.keyPath] ?? PART_SUMMARY_I18N_KEYS[cmd.keyPath];
  return summaryKey !== undefined ? translator(summaryKey) : cmd.summary;
}

export function formatRootHelp(
  commands: readonly GeneratedCommandSpec[],
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  const lines: string[] = [
    `orca (${contractVersion})`,
    `${translator(CLI_DETAIL_I18N_KEYS.USAGE_HEADER)}: orca <command> [options]`,
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.COMMANDS_HEADING)}:`,
  ];
  for (const cmd of commands) {
    const aliasText =
      cmd.aliases.length > 0
        ? ` ${translator(CLI_DETAIL_I18N_KEYS.ALIAS_INLINE, {
            aliases: cmd.aliases.map((a) => a.join(" ")).join(", "),
          })}`
        : "";
    lines.push(
      `  ${cmd.commandPath.join(" ")}${aliasText}  ${translateCommandSummary(cmd, translator)}`,
    );
  }
  lines.push(
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.BUILTIN_COMMANDS_HEADING)}:`,
    `  open       ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_OPEN_SUMMARY)}`,
    `  serve      ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_SERVE_SUMMARY)}`,
    `  service    ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_SERVICE_SUMMARY)}`,
    `  pair       ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_PAIR_SUMMARY)}`,
    `  device     ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_DEVICE_SUMMARY)}`,
    `  tailscale  ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_TAILSCALE_SUMMARY)}`,
    `  run        ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_RUN_SUMMARY)}`,
    `  side       ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_SIDE_SUMMARY)}`,
    `  setup      ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_SETUP_SUMMARY)}`,
    `  doctor     ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_DOCTOR_SUMMARY)}`,
    `  upgrade    ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_UPGRADE_SUMMARY)}`,
    `  uninstall  ${translator(CLI_DETAIL_I18N_KEYS.COMMAND_UNINSTALL_SUMMARY)}`,
    "",
    `${translator(CLI_DETAIL_I18N_KEYS.GLOBAL_OPTIONS_HEADING)}:`,
    `  --url <url>          ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
    `  --orca-home <dir>    ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    `  -h, --help           ${translator(CLI_DETAIL_I18N_KEYS.OPTION_HELP)}`,
    `  -v, --version        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_VERSION)}`,
  );
  return `${lines.join("\n")}\n`;
}

export function formatCommandHelp(
  command: GeneratedCommandSpec,
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  const lines: string[] = [
    `orca ${command.commandPath.join(" ")} (${contractVersion})`,
    translateCommandSummary(command, translator),
    translator(CLI_DETAIL_I18N_KEYS.ENDPOINT, {
      method: command.method,
      path: command.httpPath,
    }),
    translator(CLI_DETAIL_I18N_KEYS.ALLOWED_IDENTITIES, {
      identities: command.allowedIdentities.join(", "),
    }),
  ];
  if (command.aliases.length > 0) {
    lines.push(
      translator(CLI_DETAIL_I18N_KEYS.ALIASES, {
        aliases: command.aliases.map((a) => `orca ${a.join(" ")}`).join(", "),
      }),
    );
  }
  lines.push("", `${translator(CLI_DETAIL_I18N_KEYS.OPTIONS_HEADING)}:`);
  if (command.options.length === 0) {
    lines.push(`  ${translator(CLI_DETAIL_I18N_KEYS.NO_PROCEDURE_OPTIONS)}`);
  } else {
    const reqLabel = translator(CLI_DETAIL_I18N_KEYS.REQUIRED_LABEL);
    const optLabel = translator(CLI_DETAIL_I18N_KEYS.OPTIONAL_LABEL);
    for (const opt of command.options) {
      const req = opt.required ? reqLabel : optLabel;
      const choices =
        opt.enumValues !== undefined ? ` [${opt.enumValues.join("|")}]` : "";
      const desc = opt.description !== undefined ? `  ${opt.description}` : "";
      lines.push(`  --${opt.flagName} <${opt.kind}> (${req})${choices}${desc}`);
    }
    lines.push(
      `  --input-json <json> (${optLabel})  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_INPUT_JSON)}`,
    );
  }
  lines.push(
    `  -h, --help  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_COMMAND_HELP)}`,
  );
  return `${lines.join("\n")}\n`;
}

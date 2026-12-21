import { parseArgs } from "node:util";
import { StartSideTaskInputSchema, type StartSideTaskInput } from "@orca-board/contract";
import {
  formatBuiltinCommandHelp,
  invalidOptionFailure,
} from "../api-definition/arg-router.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";

export type SideStartArgsResult =
  | { readonly ok: true; readonly kind: "start_help" }
  | {
      readonly ok: true;
      readonly kind: "start";
      readonly input: StartSideTaskInput;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

const REQUIRED_FLAGS = ["role", "purpose", "prompt"] as const;

// 可选参数：命令行名 -> 请求体字段名
const OPTIONAL_FLAGS = [
  ["project-id", "projectId"],
  ["output-file", "outputFile"],
  ["cwd", "cwd"],
  ["machine", "machine"],
  ["author-role", "authorRole"],
  ["author-vendor", "authorVendor"],
  ["marker", "marker"],
] as const;

function readFlag(values: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function collectStartFields(
  values: Readonly<Record<string, unknown>>,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly fields: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly failure: CliFailure } {
  const fields: Record<string, string> = {};
  for (const key of REQUIRED_FLAGS) {
    const value = readFlag(values, key)?.trim();
    if (value === undefined || value.length === 0) {
      return { ok: false, failure: invalidOptionFailure(key, "missing_required_value", translator) };
    }
    fields[key] = value;
  }
  for (const [flag, field] of OPTIONAL_FLAGS) {
    const value = readFlag(values, flag);
    if (value === undefined) continue;
    if (value.trim().length === 0) {
      return { ok: false, failure: invalidOptionFailure(flag, "empty_value", translator) };
    }
    fields[field] = value;
  }
  return { ok: true, fields };
}

export function parseSideStartArgs(
  args: readonly string[],
  globalHelp: boolean,
  translator?: CliTranslator,
): SideStartArgsResult {
  if (globalHelp) return { ok: true, kind: "start_help" };
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        role: { type: "string" },
        purpose: { type: "string" },
        prompt: { type: "string" },
        "project-id": { type: "string" },
        "output-file": { type: "string" },
        cwd: { type: "string" },
        machine: { type: "string" },
        "author-role": { type: "string" },
        "author-vendor": { type: "string" },
        marker: { type: "string" },
        url: { type: "string" },
        "orca-home": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : "parse_error";
    return { ok: false, failure: invalidOptionFailure("args", detail, translator) };
  }
  if (parsed.values["help"] === true) return { ok: true, kind: "start_help" };

  const collected = collectStartFields(parsed.values, translator);
  if (!collected.ok) return collected;
  const urlOverride = readFlag(parsed.values, "url");
  const orcaHomeOverride = readFlag(parsed.values, "orca-home");
  const checked = StartSideTaskInputSchema.safeParse(collected.fields);
  if (!checked.success) {
    const field = String(checked.error.issues[0]?.path[0] ?? "args");
    return { ok: false, failure: invalidOptionFailure(field, "invalid_value", translator) };
  }
  return {
    ok: true,
    kind: "start",
    input: checked.data,
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

export function formatSideStartHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  const k = CLI_DETAIL_I18N_KEYS;
  const line = (flag: string, key: Parameters<CliTranslator>[0]): string =>
    `  ${flag.padEnd(22)} ${translator(key)}`;
  return formatBuiltinCommandHelp(
    "side start",
    k.COMMAND_SIDE_START_SUMMARY,
    [
      line("--role <id>", k.OPTION_SIDE_START_ROLE),
      line("--purpose <text>", k.OPTION_SIDE_START_PURPOSE),
      line("--prompt <text>", k.OPTION_SIDE_START_PROMPT),
      line("--project-id <id>", k.OPTION_SIDE_START_PROJECT_ID),
      line("--output-file <path>", k.OPTION_SIDE_START_OUTPUT_FILE),
      line("--cwd <dir>", k.OPTION_SIDE_START_CWD),
      line("--machine <id>", k.OPTION_SIDE_START_MACHINE),
      line("--author-role <id>", k.OPTION_SIDE_START_AUTHOR_ROLE),
      line("--author-vendor <name>", k.OPTION_SIDE_START_AUTHOR_VENDOR),
      line("--marker <text>", k.OPTION_SIDE_START_MARKER),
      line("--url <url>", k.OPTION_URL),
      line("--orca-home <dir>", k.OPTION_ORCA_HOME),
    ],
    contractVersion,
    translator,
  );
}

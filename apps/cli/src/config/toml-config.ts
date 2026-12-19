import {
  REMOVED_CONFIG_SECTION_SCHEMAS,
  SharedMergedConfigSchema,
  SharedOverrideConfigSchema,
  formatSafeConfigPath,
  sanitizeConfigErrorText,
  sanitizeConfigKeySegment,
  type SharedMergedConfig,
} from "@orca-board/contract";
import {
  findTomlPathLine,
  mergeConfigRecords,
} from "@orca-board/host-runtime";
import { parse as parseToml, TomlError } from "smol-toml";
import type { z } from "zod";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";

export {
  SharedMergedConfigSchema as CliMergedTomlSchema,
  SharedOverrideConfigSchema as CliOverrideTomlSchema,
  findTomlPathLine as findTomlFieldLine,
  mergeConfigRecords,
  type SharedMergedConfig as CliMergedTomlConfig,
};

function localizedReasonAndHintForZodIssue(
  field: string,
  issue: z.core.$ZodIssue,
  translate: CliTranslator,
): { readonly reason: string; readonly hint: string } {
  if (Object.hasOwn(REMOVED_CONFIG_SECTION_SCHEMAS, field)) {
    return {
      reason: sanitizeConfigErrorText(issue.message),
      hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_CHECK_DEFAULTS),
    };
  }
  if (field === "server.host") {
    return {
      reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_INVALID_HOST),
      hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_SERVER_HOST),
    };
  }
  if (field === "server.port") {
    return {
      reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_INVALID_PORT),
      hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_SERVER_PORT),
    };
  }
  if (issue.code === "unrecognized_keys") {
    const keys = issue.keys.map((key) => sanitizeConfigKeySegment(key)).join(", ");
    return {
      reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_UNRECOGNIZED_KEYS, { keys }),
      hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_UNRECOGNIZED_KEYS, { keys }),
    };
  }
  return {
    reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_SCHEMA_VALIDATION),
    hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_CHECK_DEFAULTS),
  };
}

export function buildConfigFailure(params: {
  readonly source: string;
  readonly line: number | null;
  readonly column?: number | null;
  readonly field: string;
  readonly reason: string;
  readonly hint: string;
  readonly translator?: CliTranslator;
}): CliFailure {
  return buildCliFailure({
    code: "INVALID_INPUT",
    params: {
      source: params.source,
      field: params.field,
      reason: params.reason,
      hint: params.hint,
      ...(params.line !== null ? { line: params.line } : {}),
      ...(params.column !== undefined && params.column !== null
        ? { column: params.column }
        : {}),
    },
    retryable: false,
    aiHint: "fix_input",
    detailKey:
      params.line !== null
        ? CLI_DETAIL_I18N_KEYS.INVALID_CONFIG
        : CLI_DETAIL_I18N_KEYS.INVALID_CONFIG_NO_LINE,
    ...(params.translator !== undefined ? { translator: params.translator } : {}),
  });
}

/**
 * Parses a TOML configuration layer without ever echoing raw source lines from
 * `TomlError.message` into stderr (prevents leaking sensitive file contents if
 * a malformed or non-TOML file is parsed).
 */
export function parseTomlLayer(
  source: string,
  tomlText: string,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly failure: CliFailure } {
  const translate = translator ?? defaultCliTranslator;
  try {
    return { ok: true, data: parseToml(tomlText) };
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      return {
        ok: false,
        failure: buildConfigFailure({
          source,
          line: err.line,
          column: err.column,
          field: "toml",
          reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_TOML_SYNTAX, {
            line: err.line,
            column: err.column,
          }),
          hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_TOML_SYNTAX),
          ...(translator !== undefined ? { translator } : {}),
        }),
      };
    }
    return {
      ok: false,
      failure: buildConfigFailure({
        source,
        line: null,
        field: "toml",
        reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_TOML_PARSE_FAILED),
        hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_TOML_UTF8),
        ...(translator !== undefined ? { translator } : {}),
      }),
    };
  }
}

export function validateTomlSchema<T>(
  source: string,
  tomlText: string,
  rawData: Record<string, unknown>,
  schema: z.ZodType<T>,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: CliFailure } {
  const translate = translator ?? defaultCliTranslator;
  const parsed = schema.safeParse(rawData);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }
  const first = parsed.error.issues[0];
  if (first === undefined) {
    return {
      ok: false,
      failure: buildConfigFailure({
        source,
        line: null,
        field: "config",
        reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_SCHEMA_VALIDATION),
        hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_CHECK_DEFAULTS),
        ...(translator !== undefined ? { translator } : {}),
      }),
    };
  }
  const lookupPath =
    first.code === "unrecognized_keys" && first.keys[0] !== undefined
      ? [...first.path, first.keys[0]]
      : first.path;
  const joined = formatSafeConfigPath(lookupPath);
  const field = joined.length > 0 ? joined : "config";
  const localized = localizedReasonAndHintForZodIssue(field, first, translate);
  return {
    ok: false,
    failure: buildConfigFailure({
      source,
      line: findTomlPathLine(tomlText, lookupPath),
      field,
      reason: sanitizeConfigErrorText(localized.reason),
      hint: sanitizeConfigErrorText(localized.hint),
      ...(translator !== undefined ? { translator } : {}),
    }),
  };
}

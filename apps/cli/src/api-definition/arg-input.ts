import { randomUUID } from "node:crypto";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { invalidOptionFailure } from "./arg-router.ts";
import type { CliOptionSpec, GeneratedCommandSpec } from "./generator.ts";
import type { CliFailure, CliTranslator } from "../shared/messages.ts";

/** A value the command made up itself, to be shown when sending fails so that the same one can be sent again. */
export interface GeneratedOptionValue {
  readonly flagName: string;
  readonly value: string;
}

export type ParseProcedureInputResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly input: unknown;
      /** Only set when the command made up at least one value. */
      readonly generated?: readonly GeneratedOptionValue[];
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

const PlainRecordSchema = z.record(z.string(), z.unknown());

function coerceOptionValue(
  opt: CliOptionSpec,
  raw: string | boolean | readonly (string | boolean)[],
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly failure: CliFailure } {
  if (opt.kind === "boolean") {
    return { ok: true, value: raw === true };
  }
  if (opt.kind === "array") {
    const items = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    return { ok: true, value: items };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      failure: invalidOptionFailure(opt.flagName, "expected_string", translator),
    };
  }
  if (opt.kind === "string") {
    return { ok: true, value: raw };
  }
  if (opt.kind === "integer" || opt.kind === "number") {
    const num = Number(raw);
    const valid =
      raw.trim().length > 0 &&
      Number.isFinite(num) &&
      (opt.kind === "number" || Number.isInteger(num));
    if (!valid) {
      return {
        ok: false,
        failure: invalidOptionFailure(
          opt.flagName,
          `expected_${opt.kind}`,
          translator,
        ),
      };
    }
    return { ok: true, value: num };
  }
  try {
    return { ok: true, value: parseJson(raw, z.unknown()) };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : "invalid_json";
    return {
      ok: false,
      failure: invalidOptionFailure(opt.flagName, detail, translator),
    };
  }
}

function buildParseArgsConfig(
  command: GeneratedCommandSpec,
): ParseArgsOptionsConfig {
  const config: ParseArgsOptionsConfig = {
    help: { type: "boolean", short: "h" },
    url: { type: "string" },
    "orca-home": { type: "string" },
  };
  if (command.inputSchema !== null) {
    config["input-json"] = { type: "string" };
  }
  for (const opt of command.options) {
    if (opt.kind === "boolean") {
      config[opt.flagName] = { type: "boolean" };
    } else if (opt.kind === "array") {
      config[opt.flagName] = { type: "string", multiple: true };
    } else {
      config[opt.flagName] = { type: "string" };
    }
  }
  return config;
}

function buildRawPayload(
  command: GeneratedCommandSpec,
  values: Readonly<
    Record<string, string | boolean | (string | boolean)[] | undefined>
  >,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | { readonly ok: false; readonly failure: CliFailure } {
  const payload: Record<string, unknown> = {};
  const inputJson = values["input-json"];
  if (typeof inputJson === "string") {
    try {
      Object.assign(payload, parseJson(inputJson, PlainRecordSchema));
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : "invalid_json";
      return {
        ok: false,
        failure: invalidOptionFailure("input-json", detail, translator),
      };
    }
  }
  for (const opt of command.options) {
    const raw = values[opt.flagName];
    if (raw === undefined) {
      continue;
    }
    const coerced = coerceOptionValue(opt, raw, translator);
    if (!coerced.ok) {
      return coerced;
    }
    payload[opt.propName] = coerced.value;
  }
  return { ok: true, payload };
}

function fillGeneratedOptions(
  command: GeneratedCommandSpec,
  payload: Readonly<Record<string, unknown>>,
): {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly made: { readonly generated?: readonly GeneratedOptionValue[] };
} {
  const filled: Record<string, unknown> = { ...payload };
  const generated: GeneratedOptionValue[] = [];
  for (const opt of command.options) {
    if (opt.generate === undefined || Object.hasOwn(payload, opt.propName)) {
      continue;
    }
    const value = randomUUID();
    filled[opt.propName] = value;
    generated.push({ flagName: opt.flagName, value });
  }
  return { payload: filled, made: generated.length > 0 ? { generated } : {} };
}

export function validateProcedureInput<T>(
  schema: z.ZodType<T>,
  payload: unknown,
  translator?: CliTranslator,
):
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: CliFailure } {
  const validated = schema.safeParse(payload);
  if (validated.success) {
    return { ok: true, data: validated.data };
  }
  const firstIssue = validated.error.issues[0];
  const field =
    firstIssue !== undefined && firstIssue.path.length > 0
      ? firstIssue.path.map(String).join(".")
      : "input";
  return {
    ok: false,
    failure: invalidOptionFailure(
      field,
      firstIssue?.message ?? "validation_failed",
      translator,
    ),
  };
}

export function parseGeneratedCommandArgs(
  command: GeneratedCommandSpec,
  args: readonly string[],
  translator?: CliTranslator,
): ParseProcedureInputResult {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      options: buildParseArgsConfig(command),
      strict: true,
      allowPositionals: false,
    });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : "parse_error";
    return {
      ok: false,
      failure: invalidOptionFailure("args", detail, translator),
    };
  }
  if (parsed.values["help"] === true) {
    return { ok: true, help: true };
  }
  const urlOverride =
    typeof parsed.values["url"] === "string" ? parsed.values["url"] : undefined;
  const orcaHomeOverride =
    typeof parsed.values["orca-home"] === "string"
      ? parsed.values["orca-home"]
      : undefined;
  if (command.inputSchema === null) {
    return {
      ok: true,
      help: false,
      input: undefined,
      ...(urlOverride !== undefined ? { urlOverride } : {}),
      ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    };
  }
  const assembled = buildRawPayload(command, parsed.values, translator);
  if (!assembled.ok) {
    return assembled;
  }
  const { payload, made } = fillGeneratedOptions(command, assembled.payload);
  const validated = validateProcedureInput(
    command.inputSchema,
    payload,
    translator,
  );
  if (!validated.ok) {
    return validated;
  }
  return {
    ok: true,
    help: false,
    input: validated.data,
    ...made,
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
  };
}

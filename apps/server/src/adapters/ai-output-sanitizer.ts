import { ORPCError } from "@orpc/server";
import { mapFields } from "./log-sanitizer.ts";
import {
  buildLosslessRules,
  scrubLossless,
  type SanitizerContext,
  type ScrubRule,
} from "./lossless-scrub.ts";

const ID_FIELD_NAMES: ReadonlySet<string> = new Set([
  "terminalId",
  "machineCode",
  "queueEntryId",
  "role",
  "model",
  "selectedMachineCode",
  "targetMachineCodes",
  "requiredMachineCode",
  "rootRoleId",
]);

const PRIVATE_KEY_RULE: ScrubRule = {
  pattern:
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu,
  replace: () => "[redacted-private-key]",
};

interface OutputRules {
  readonly text: readonly ScrubRule[];
  readonly id: readonly ScrubRule[];
}

function buildOutputRules(context: SanitizerContext): OutputRules {
  return {
    text: [PRIVATE_KEY_RULE, ...buildLosslessRules(context)],
    id: [PRIVATE_KEY_RULE, ...buildLosslessRules(context, { keepMachineNames: true })],
  };
}

function hasToJson(value: object): value is { toJSON: () => unknown } {
  return "toJSON" in value && typeof value.toJSON === "function";
}

function sanitizeNode(value: unknown, rules: OutputRules, isId: boolean): unknown {
  if (typeof value === "string") return scrubLossless(value, isId ? rules.id : rules.text);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => sanitizeNode(item, rules, isId));
  if (hasToJson(value)) return sanitizeNode(value.toJSON(), rules, isId);
  return mapFields(
    value,
    (name) => scrubLossless(name, rules.id),
    (name, item) => sanitizeNode(item, rules, ID_FIELD_NAMES.has(name)),
  );
}

export function sanitizeAiOutput(value: unknown, context: SanitizerContext): unknown {
  return sanitizeNode(value, buildOutputRules(context), false);
}

export function sanitizeAiOutputError(
  error: ORPCError<string, unknown>,
  context: SanitizerContext,
): ORPCError<string, unknown> {
  const rules = buildOutputRules(context);
  return new ORPCError(error.code, {
    defined: error.defined,
    status: error.status,
    message: scrubLossless(error.message, rules.text),
    data: sanitizeNode(error.data, rules, false),
  });
}

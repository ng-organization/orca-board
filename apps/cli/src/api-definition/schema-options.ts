import { z } from "zod";

export type CliOptionKind =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "json";

/**
 * Mark on an input field (`.meta({ "x-orca-cli-generate": "uuid" })`) that the command fills in when it is not given.
 * The backend still requires the field.
 */
const CLI_GENERATE_MARK = "x-orca-cli-generate";

export interface CliOptionSpec {
  readonly propName: string;
  readonly flagName: string;
  readonly kind: CliOptionKind;
  readonly required: boolean;
  readonly description?: string;
  readonly enumValues?: readonly string[];
  readonly generate?: "uuid";
}

export function camelToKebab(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/_/gu, "-")
    .toLowerCase();
}

export function readRecordField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  for (const [entryKey, entryVal] of Object.entries(value)) {
    if (entryKey === key) {
      return entryVal;
    }
  }
  return undefined;
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return undefined;
    }
    items.push(entry);
  }
  return items;
}

function unwrapNullableSchema(schema: unknown): unknown {
  const anyOf = readRecordField(schema, "anyOf");
  if (!Array.isArray(anyOf)) {
    return schema;
  }
  const nonNull = anyOf.filter(
    (branch) => readRecordField(branch, "type") !== "null",
  );
  return nonNull.length === 1 ? nonNull[0] : schema;
}

function inferOptionKind(propSchema: unknown): {
  readonly kind: CliOptionKind;
  readonly enumValues?: readonly string[];
} {
  const unwrapped = unwrapNullableSchema(propSchema);
  const enumVals = readStringArray(readRecordField(unwrapped, "enum"));
  if (enumVals !== undefined && enumVals.length > 0) {
    return { kind: "string", enumValues: enumVals };
  }
  const typeVal = readRecordField(unwrapped, "type");
  if (typeVal === "boolean") return { kind: "boolean" };
  if (typeVal === "integer") return { kind: "integer" };
  if (typeVal === "number") return { kind: "number" };
  if (typeVal === "string") return { kind: "string" };
  if (typeVal === "array") return { kind: "array" };
  return { kind: "json" };
}

export function extractOptionsFromInputSchema(
  schema: unknown,
): readonly CliOptionSpec[] {
  if (!(schema instanceof z.ZodType)) {
    return [];
  }
  const jsonSchema = z.toJSONSchema(schema, { unrepresentable: "any" });
  const properties = readRecordField(jsonSchema, "properties");
  if (typeof properties !== "object" || properties === null) {
    return [];
  }
  const requiredList = readStringArray(readRecordField(jsonSchema, "required"));
  const requiredSet = new Set(requiredList ?? []);
  const options: CliOptionSpec[] = [];
  const entries = Object.entries(properties).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [propName, propSchema] of entries) {
    const inferred = inferOptionKind(propSchema);
    const descriptionRaw = readRecordField(propSchema, "description");
    const description =
      typeof descriptionRaw === "string" && descriptionRaw.length > 0
        ? descriptionRaw
        : undefined;
    const generate: CliOptionSpec["generate"] =
      readRecordField(propSchema, CLI_GENERATE_MARK) === "uuid" ? "uuid" : undefined;
    options.push({
      propName,
      flagName: camelToKebab(propName),
      kind: inferred.kind,
      required: requiredSet.has(propName) && generate === undefined,
      ...(description !== undefined ? { description } : {}),
      ...(inferred.enumValues !== undefined
        ? { enumValues: inferred.enumValues }
        : {}),
      ...(generate !== undefined ? { generate } : {}),
    });
  }
  return options;
}

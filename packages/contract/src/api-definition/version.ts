import {
  getEventIteratorSchemaDetails,
  type AnyContractRouter,
  type AnySchema,
} from "@orpc/contract";
import { z } from "zod";
import { listContractProcedures, readRecordProperty } from "./procedure.ts";
import { sha256Hex } from "../shared/sha256.ts";

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (typeof value === "object" && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (entry !== undefined) {
        sorted[key] = canonicalizeJson(entry);
      }
    }
    return sorted;
  }
  return value;
}

function isStandardSchema(value: unknown): value is AnySchema {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!("~standard" in value)) {
    return false;
  }
  const standard = value["~standard"];
  return typeof standard === "object" && standard !== null;
}

function describeSchema(schema: unknown): unknown {
  if (schema === undefined || schema === null) {
    return null;
  }
  if (isStandardSchema(schema)) {
    const iteratorDetails = getEventIteratorSchemaDetails(schema);
    if (iteratorDetails !== undefined) {
      return {
        kind: "event_iterator",
        yields: describeSchema(iteratorDetails.yields),
        returns: describeSchema(iteratorDetails.returns),
      };
    }
  }
  if (schema instanceof z.ZodType) {
    return z.toJSONSchema(schema, { unrepresentable: "any" });
  }
  if (isStandardSchema(schema)) {
    return { vendor: schema["~standard"].vendor };
  }
  return null;
}

function describeErrorMap(errorMap: unknown): Record<string, unknown> {
  if (typeof errorMap !== "object" || errorMap === null) {
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const [code, item] of Object.entries(errorMap).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const status = readRecordProperty(item, "status");
    const message = readRecordProperty(item, "message");
    const data = readRecordProperty(item, "data");
    result[code] = {
      status: status ?? null,
      message: message ?? null,
      data: describeSchema(data),
    };
  }
  return result;
}

export function computeContractVersion(router: AnyContractRouter): string {
  const descriptors = listContractProcedures(router).map((entry) => {
    const def = entry.procedure["~orpc"];
    const meta: unknown = def.meta;
    const inputSchema: unknown = def.inputSchema;
    const outputSchema: unknown = def.outputSchema;
    const errorMap: unknown = def.errorMap;
    return {
      keyPath: entry.keyPath,
      method: def.route.method ?? null,
      path: def.route.path ?? null,
      successStatus: def.route.successStatus ?? null,
      meta,
      input: describeSchema(inputSchema),
      output: describeSchema(outputSchema),
      errors: describeErrorMap(errorMap),
    };
  });
  const canonical = JSON.stringify(canonicalizeJson(descriptors));
  return `v1-${sha256Hex(canonical).slice(0, 16)}`;
}

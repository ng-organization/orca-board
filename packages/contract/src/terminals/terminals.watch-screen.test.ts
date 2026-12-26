import { getEventIteratorSchemaDetails, isContractProcedure, type AnyContractProcedure, type AnyContractRouter, type AnySchema } from "@orpc/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractPackage from "../index.ts";
import { validateContractMetadata } from "../index.ts";

const KEY_PATH = "terminals.watchScreen";

function isSchema(value: unknown): value is AnySchema {
  return typeof value === "object" && value !== null && "~standard" in value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function isRouter(value: unknown): value is AnyContractRouter {
  return isContractProcedure(value) || (isPlainObject(value) && Object.values(value).every((child) => isRouter(child)));
}

function collect(node: unknown, path: readonly string[], out: Map<AnyContractProcedure, string>): void {
  if (isContractProcedure(node)) {
    out.set(node, path.join("."));
    return;
  }
  if (!isPlainObject(node) || path.length > 4) return;
  for (const [key, child] of Object.entries(node)) collect(child, [...path, key], out);
}

function findWatchScreen(): { readonly procedures: readonly AnyContractProcedure[]; readonly routers: readonly AnyContractRouter[] } {
  const procedures = new Set<AnyContractProcedure>();
  const routers: AnyContractRouter[] = [];
  for (const exported of Object.values(contractPackage)) {
    const found = new Map<AnyContractProcedure, string>();
    collect(exported, [], found);
    for (const [procedure, keyPath] of found) {
      if (keyPath !== KEY_PATH) continue;
      procedures.add(procedure);
      if (isRouter(exported)) routers.push(exported);
    }
  }
  return { procedures: [...procedures], routers };
}

function objectSchemas(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    for (const item of node) objectSchemas(item, out);
    return out;
  }
  if (!isPlainObject(node)) return out;
  if (isPlainObject(node["properties"])) out.push(node);
  for (const child of Object.values(node)) objectSchemas(child, out);
  return out;
}

function namesEvent(propertySchema: unknown, name: string): boolean {
  if (!isPlainObject(propertySchema)) return false;
  const values = propertySchema["enum"];
  return propertySchema["const"] === name || (Array.isArray(values) && values.length === 1 && values[0] === name);
}

function eventVariants(eventJsonSchema: unknown, name: string): Record<string, unknown>[] {
  return objectSchemas(eventJsonSchema).filter((schema) => {
    const properties = schema["properties"];
    return isPlainObject(properties) && Object.values(properties).some((p) => namesEvent(p, name));
  });
}

function requiredFields(schema: Record<string, unknown>): readonly unknown[] {
  const required = schema["required"];
  return Array.isArray(required) ? required : [];
}

it("第 1 条：接口约定里有 terminals.watchScreen：GET /terminals/{terminalId}/screen/stream，只给交办人，AI 命令工具里没有", () => {
  const { procedures, routers } = findWatchScreen();
  expect(procedures).toHaveLength(1);
  const procedure = procedures[0];
  if (procedure === undefined) return;
  const def = procedure["~orpc"];
  expect(def.route.method).toBe("GET");
  expect(def.route.path).toBe("/terminals/{terminalId}/screen/stream");
  expect(def.meta).toMatchObject({ access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false } });
  const errorMap: unknown = def.errorMap;
  expect(isPlainObject(errorMap) ? Object.keys(errorMap) : []).toEqual(expect.arrayContaining(["TERMINAL_NOT_FOUND", "MACHINE_UNREACHABLE"]));
  for (const router of routers) {
    expect(validateContractMetadata(router).filter((v) => v.procedure === KEY_PATH)).toEqual([]);
  }
});

it("第 1 条：terminals.watchScreen 的输出是 SSE 事件流，含 init、output、resize、end 四种事件和各自的字段", () => {
  const procedure = findWatchScreen().procedures[0];
  expect(procedure).toBeDefined();
  if (procedure === undefined) return;
  const outputSchema: unknown = procedure["~orpc"].outputSchema;
  const details = getEventIteratorSchemaDetails(isSchema(outputSchema) ? outputSchema : undefined);
  expect(details).toBeDefined();
  const yields = details?.yields;
  expect(yields).toBeInstanceOf(z.ZodType);
  if (!(yields instanceof z.ZodType)) return;
  const eventJsonSchema = z.toJSONSchema(yields, { io: "output", unrepresentable: "any" });

  const expectedFields: Readonly<Record<string, readonly string[]>> = {
    init: ["cols", "rows"],
    output: ["data"],
    resize: ["cols", "rows"],
    end: ["reason"],
  };
  for (const [name, fields] of Object.entries(expectedFields)) {
    const variants = eventVariants(eventJsonSchema, name);
    expect(variants.length, `event "${name}"`).toBeGreaterThan(0);
    expect(variants.some((v) => fields.every((f) => requiredFields(v).includes(f))), `event "${name}" requires ${fields.join(", ")}`).toBe(true);
  }
});

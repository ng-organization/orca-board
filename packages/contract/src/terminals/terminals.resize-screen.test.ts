// 验收测试：#624 验收标准第 1 条——接口约定里 terminals.watchScreen 接受可选成对的 cols/rows、
// init 事件支持可选 streamId；新增 terminals.resizeScreen（POST /terminals/{terminalId}/screen/resize），
// 仅交办人可调、AI 命令工具不暴露，输入输出与错误码正确。
import {
  getEventIteratorSchemaDetails,
  isContractProcedure,
  type AnyContractProcedure,
  type AnyContractRouter,
  type AnySchema,
} from "@orpc/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractPackage from "../index.ts";
import { validateContractMetadata } from "../index.ts";

const WATCH_KEY_PATH = "terminals.watchScreen";
const RESIZE_KEY_PATH = "terminals.resizeScreen";

function isSchema(value: unknown): value is AnySchema {
  return typeof value === "object" && value !== null && "~standard" in value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isRouter(value: unknown): value is AnyContractRouter {
  return (
    isContractProcedure(value) ||
    (isPlainObject(value) && Object.values(value).every((child) => isRouter(child)))
  );
}

function collectProcedures(
  node: unknown,
  path: readonly string[],
  out: Map<AnyContractProcedure, string>,
): void {
  if (isContractProcedure(node)) {
    out.set(node, path.join("."));
    return;
  }
  if (!isPlainObject(node) || path.length > 4) return;
  for (const [key, child] of Object.entries(node)) {
    collectProcedures(child, [...path, key], out);
  }
}

function findProcedures(keyPath: string): {
  readonly procedures: readonly AnyContractProcedure[];
  readonly routers: readonly AnyContractRouter[];
} {
  const procedures = new Set<AnyContractProcedure>();
  const routers: AnyContractRouter[] = [];
  for (const exported of Object.values(contractPackage)) {
    const found = new Map<AnyContractProcedure, string>();
    collectProcedures(exported, [], found);
    for (const [procedure, path] of found) {
      if (path !== keyPath) continue;
      procedures.add(procedure);
      if (isRouter(exported)) routers.push(exported);
    }
  }
  return { procedures: [...procedures], routers };
}

function requireSingleProcedure(keyPath: string): {
  readonly procedure: AnyContractProcedure;
  readonly routers: readonly AnyContractRouter[];
} {
  const { procedures, routers } = findProcedures(keyPath);
  if (procedures.length !== 1 || procedures[0] === undefined) {
    throw new Error(`Expected exactly 1 contract procedure at "${keyPath}", found ${String(procedures.length)}`);
  }
  return { procedure: procedures[0], routers };
}

function requireZodSchema(value: unknown, label: string): z.ZodType {
  if (!(value instanceof z.ZodType)) {
    throw new Error(`Expected ${label} to be a ZodType schema`);
  }
  return value;
}

it("第 1 条：terminals.watchScreen 接受可选且必须成对的 cols/rows，init 事件支持可选 streamId", () => {
  const { procedure } = requireSingleProcedure(WATCH_KEY_PATH);
  const inputSchema = requireZodSchema(procedure["~orpc"].inputSchema, `${WATCH_KEY_PATH}.inputSchema`);

  expect(inputSchema.safeParse({ terminalId: "m1:t1" }).success).toBe(true);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 42, rows: 30 }).success).toBe(true);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 1, rows: 65535 }).success).toBe(true);

  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 42 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", rows: 30 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 0, rows: 30 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 42, rows: 65536 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 42.5, rows: 30 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 42, rows: 30, extra: 1 }).success).toBe(false);

  const outputSchema: unknown = procedure["~orpc"].outputSchema;
  const details = getEventIteratorSchemaDetails(isSchema(outputSchema) ? outputSchema : undefined);
  const eventSchema = requireZodSchema(details?.yields, `${WATCH_KEY_PATH}.outputSchema.yields`);

  expect(eventSchema.safeParse({ kind: "init", cols: 80, rows: 24 }).success).toBe(true);
  expect(eventSchema.safeParse({ kind: "init", cols: 42, rows: 30, streamId: "stream-1" }).success).toBe(true);
  expect(eventSchema.safeParse({ kind: "init", cols: 42, rows: 30, streamId: "" }).success).toBe(false);
});

it("第 1 条：接口约定里有 terminals.resizeScreen（POST /terminals/{terminalId}/screen/resize），仅交办人可调、AI 命令工具不暴露，输入输出与错误码正确", () => {
  const { procedure, routers } = requireSingleProcedure(RESIZE_KEY_PATH);
  const def = procedure["~orpc"];

  expect(def.route.method).toBe("POST");
  expect(def.route.path).toBe("/terminals/{terminalId}/screen/resize");
  expect(def.meta).toMatchObject({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });

  const errorMap: unknown = def.errorMap;
  expect(isPlainObject(errorMap) ? Object.keys(errorMap) : []).toEqual(
    expect.arrayContaining(["TERMINAL_NOT_FOUND", "MACHINE_UNREACHABLE"]),
  );
  for (const router of routers) {
    expect(validateContractMetadata(router).filter((v) => v.procedure === RESIZE_KEY_PATH)).toEqual([]);
  }

  const inputSchema = requireZodSchema(def.inputSchema, `${RESIZE_KEY_PATH}.inputSchema`);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", streamId: "stream-1", cols: 64, rows: 28 }).success).toBe(true);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", streamId: "", cols: 64, rows: 28 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", cols: 64, rows: 28 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", streamId: "stream-1", cols: 0, rows: 28 }).success).toBe(false);
  expect(inputSchema.safeParse({ terminalId: "m1:t1", streamId: "stream-1", cols: 64, rows: 65536 }).success).toBe(false);
  expect(
    inputSchema.safeParse({ terminalId: "m1:t1", streamId: "stream-1", cols: 64, rows: 28, extra: true }).success,
  ).toBe(false);

  const outputSchema = requireZodSchema(def.outputSchema, `${RESIZE_KEY_PATH}.outputSchema`);
  expect(outputSchema.safeParse({ cols: 64, rows: 28 }).success).toBe(true);
  expect(outputSchema.safeParse({ cols: 64 }).success).toBe(false);
  expect(outputSchema.safeParse({ cols: 0, rows: 28 }).success).toBe(false);
  expect(outputSchema.safeParse({ cols: 64, rows: 28, extra: 1 }).success).toBe(false);
});

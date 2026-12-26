// #575 验收预写，第 5 条（接口约定和 OpenAPI 那一半）：`segment2Contract` 的配对接口并进主接口 `contract`，
// 旧的 `auth.createOneTimeCode`、`auth.exchangeCode` 删掉；后台挂出的所有接口里，免凭证的只剩 `pairing.exchange`；
// 仓库里提交的 OpenAPI 文档（docs/reference/openapi.json）也一样。文档跟接口约定是否一致由 `pnpm run check:openapi` 管（第 8 条）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { RestrictedCredentialFileSchema, contract, listContractProcedures, parseJson, type AnyContractRouter } from "../index.ts";

const ProcedureMetaSchema = z.looseObject({ access: z.looseObject({ auth: z.string() }) });
const OPENAPI_FILE = resolve(import.meta.dirname, "../../../../docs/reference/openapi.json");
const OpenApiOperationSchema = z.looseObject({ operationId: z.string(), security: z.array(z.unknown()).optional() });
const OpenApiSpecSchema = z.looseObject({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) });

interface OpenApiOperation {
  readonly path: string;
  readonly method: string;
  readonly operationId: string;
  readonly needsBearer: boolean;
}

function listOpenApiOperations(): OpenApiOperation[] {
  const spec = parseJson(readFileSync(OPENAPI_FILE, "utf8"), OpenApiSpecSchema);
  const out: OpenApiOperation[] = [];
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const [method, raw] of Object.entries(ops)) {
      const op = OpenApiOperationSchema.safeParse(raw);
      if (op.success) out.push({ path, method, operationId: op.data.operationId, needsBearer: (op.data.security ?? []).length > 0 });
    }
  }
  return out;
}



function routeOf(router: AnyContractRouter, keyPath: string): { readonly method: unknown; readonly path: unknown } {
  const entry = listContractProcedures(router).find((e) => e.keyPath === keyPath);
  if (entry === undefined) throw new Error(`${keyPath} is not in the router`);
  const route = entry.procedure["~orpc"].route;
  return { method: route.method, path: route.path };
}

describe("#575 第 5 条：配对接口并进主接口，免凭证的只剩 pairing.exchange", () => {
  it("第 5 条：主接口 contract 里有 pairing.create（POST /pairing）、pairing.exchange（POST /pairing/exchange），没有 auth.*", () => {
    const keyPaths = listContractProcedures(contract).map((e) => e.keyPath);
    expect(keyPaths).toContain("pairing.create");
    expect(keyPaths).toContain("pairing.exchange");
    expect(keyPaths.filter((k) => k.startsWith("auth."))).toEqual([]);
    expect(routeOf(contract, "pairing.create")).toEqual({ method: "POST", path: "/pairing" });
    expect(routeOf(contract, "pairing.exchange")).toEqual({ method: "POST", path: "/pairing/exchange" });
  });

  it("第 5 条：后台挂出的所有接口里，不要求凭证的只有 pairing.exchange", () => {
    const unauthenticated: string[] = [];
    for (const entry of listContractProcedures(contract)) {
      const meta = ProcedureMetaSchema.safeParse(entry.procedure["~orpc"].meta);
      if (!meta.success || meta.data.access.auth !== "bearer") unauthenticated.push(entry.keyPath);
    }
    expect(unauthenticated).toEqual(["pairing.exchange"]);
  });

  it("第 5 条：OpenAPI 文档里有 POST /pairing（pairing.create）、POST /pairing/exchange（pairing.exchange），没有 /auth/one-time-code、/auth/exchange", () => {
    const operations = listOpenApiOperations();
    expect(operations).toContainEqual(expect.objectContaining({ path: "/pairing", method: "post", operationId: "pairing.create" }));
    expect(operations).toContainEqual(expect.objectContaining({ path: "/pairing/exchange", method: "post", operationId: "pairing.exchange" }));
    expect(operations.filter((op) => op.path.startsWith("/auth/") || op.operationId.startsWith("auth."))).toEqual([]);
  });

  it("第 5 条：OpenAPI 文档里不要求凭证（security 为空）的操作只有 pairing.exchange", () => {
    expect(listOpenApiOperations().filter((op) => !op.needsBearer).map((op) => op.operationId)).toEqual(["pairing.exchange"]);
  });
});

it("受限凭证文件契约严格拒绝裸交办人 { token } 对象", () => {
  const bareOwnerToken = { token: "orca_test_owner_token_12345678901234567890" };
  expect(RestrictedCredentialFileSchema.safeParse(bareOwnerToken).success).toBe(false);
});

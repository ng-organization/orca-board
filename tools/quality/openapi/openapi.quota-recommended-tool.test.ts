import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contract, parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OPENAPI_RELATIVE_PATH, generateOpenApiDocument } from "../check-openapi.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function child(node: unknown, key: string): unknown {
  return typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined;
}

const REF_PREFIX = "#/components/schemas/";

function deref(doc: unknown, node: unknown): unknown {
  const ref = child(node, "$ref");
  return typeof ref === "string" && ref.startsWith(REF_PREFIX)
    ? child(child(child(doc, "components"), "schemas"), ref.slice(REF_PREFIX.length))
    : node;
}

function inline(doc: unknown, node: unknown, depth = 0): unknown {
  if (depth > 32) return node;
  const target = deref(doc, node);
  if (Array.isArray(target)) return target.map((item: unknown) => inline(doc, item, depth + 1));
  if (typeof target !== "object" || target === null) return target;
  return Object.fromEntries(Object.entries(target).map(([key, value]: [string, unknown]) => [key, inline(doc, value, depth + 1)]));
}

function groupSchemaOf(doc: unknown): unknown {
  const path = ["paths", "/quota", "get", "responses", "200", "content", "application/json", "schema", "properties", "providers", "items"];
  return inline(doc, path.reduce<unknown>((node, key) => child(deref(doc, node), key), doc));
}

function snapshotDoc(): unknown {
  return parseJson(readFileSync(resolve(REPO_ROOT, OPENAPI_RELATIVE_PATH), "utf8"), z.unknown());
}

describe("#1019 AC5 OpenAPI 快照含 recommendedTool", () => {
  it("AC5：快照里 GET /quota 的分组有 recommendedTool（对象含 toolName / installCommand，可为 null，非必填）", () => {
    const group = groupSchemaOf(snapshotDoc());
    const tool = child(child(group, "properties"), "recommendedTool");
    expect(tool, "recommendedTool missing from openapi.json GET /quota group").toBeDefined();
    const text = JSON.stringify(tool);
    expect(text).toContain('"toolName"');
    expect(text).toContain('"installCommand"');
    expect(text).toContain('"null"');
    const required: unknown = child(group, "required");
    expect(Array.isArray(required) ? required : []).not.toContain("recommendedTool");
  });

  it("AC5：快照里 GET /quota 的分组定义与从契约现生成的完全一致", async () => {
    const generated = await generateOpenApiDocument(contract, true);
    expect(child(child(groupSchemaOf(generated), "properties"), "recommendedTool")).toBeDefined();
    expect(groupSchemaOf(snapshotDoc())).toEqual(groupSchemaOf(generated));
  });
});

import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const DEPENDENCIES = ["@orpc/openapi", "@orpc/zod", "zod"];

function partSource(procedure: string): string {
  return `import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { baseProcedure, defineProcedure } from "../api-definition/procedure.ts";
const complete = (path) => defineProcedure({
  method: "GET", path, summary: "Probe", description: "Probe", tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false },
});
const output = z.strictObject({ ok: z.boolean() });
export const part = defineContractPart({ contract: { workGroups: { partProbe: ${procedure}.output(output) } } });
export const unused = baseProcedure;
`;
}

const PARTS = {
  none: null,
  complete: partSource(`complete("/work-groups/part-probe")`),
  noMetadata: partSource(`baseProcedure.route({ method: "GET", path: "/work-groups/part-probe" })`),
  noDocument: partSource(`complete("/work-groups/part-probe/{probeId}").input(z.strictObject({ other: z.string() }))`),
};
type Variant = keyof typeof PARTS;

let root = "";
const loaded = new Map<Variant, unknown>();

async function createCopy(variant: Variant): Promise<void> {
  const dir = join(root, variant);
  await cp(join(REPO_ROOT, "packages/contract/src"), join(dir, "packages/contract/src"), {
    recursive: true,
    filter: (source) => !/\.test\.ts$|\.part\.ts$/u.test(source),
  });
  await cp(join(REPO_ROOT, "packages/contract/package.json"), join(dir, "packages/contract/package.json"));
  await symlink(await realpath(join(REPO_ROOT, "packages/contract/node_modules")), join(dir, "packages/contract/node_modules"));
  await writeFile(join(dir, "package.json"), `{"type":"module"}`, "utf8");
  for (const file of ["check-openapi.ts", "check-shared.ts"]) {
    await cp(join(REPO_ROOT, "tools/quality", file), join(dir, "tools/quality", file));
  }
  await mkdir(join(dir, "node_modules/@orca-board"), { recursive: true });
  await mkdir(join(dir, "node_modules/@orpc"), { recursive: true });
  await symlink(join(dir, "packages/contract"), join(dir, "node_modules/@orca-board/contract"));
  for (const name of DEPENDENCIES) await symlink(await realpath(join(REPO_ROOT, "node_modules", name)), join(dir, "node_modules", name));
  const source = PARTS[variant];
  if (source !== null) await writeFile(join(dir, "packages/contract/src/work-groups/part-probe.part.ts"), source, "utf8");
  loaded.set(variant, await import(join(dir, "tools/quality/check-openapi.ts")));
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orca-openapi-parts-")));
  await Promise.all([createCopy("none"), createCopy("complete"), createCopy("noMetadata"), createCopy("noDocument")]);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function call(variant: Variant, name: string, args: readonly unknown[]): unknown {
  const module = loaded.get(variant);
  const fn: unknown = typeof module === "object" && module !== null ? Reflect.get(module, name) : null;
  if (typeof fn !== "function") throw new Error(`check-openapi.ts 没有导出函数 ${name}`);
  return Reflect.apply(fn, undefined, args);
}

async function check(variant: Variant, committed: string): Promise<{ ok: boolean; report: string }> {
  const source = z.record(z.string(), z.unknown()).parse(call(variant, "createDefaultSource", [join(root, variant)]));
  try {
    const result = z.looseObject({ ok: z.boolean(), violations: z.array(z.unknown()) }).parse(await call(variant, "checkOpenApi", [
      { ...source, isSpecTracked: () => Promise.resolve(true), readSpecText: () => Promise.resolve(committed) },
    ]));
    return { ok: result.ok, report: JSON.stringify(result.violations) };
  } catch (err: unknown) {
    return { ok: false, report: err instanceof Error ? err.message : String(err) };
  }
}

async function oldDocument(): Promise<string> {
  return z.string().parse(await call("none", "renderOpenApiJson", []));
}

it("第 8 条：多了小文件里的接口，旧文档不用重新生成，check:openapi 照过；整份文档里有这个接口", async () => {
  const committed = await oldDocument();
  expect(committed).not.toContain("/work-groups/part-probe");
  expect(JSON.stringify(await call("complete", "generateOpenApiDocument", []))).toContain("/work-groups/part-probe");
  expect(await check("complete", committed)).toEqual({ ok: true, report: "[]" });
});

it.each([
  { name: "缺元数据", variant: "noMetadata" },
  { name: "元数据齐全但生成不出文档", variant: "noDocument" },
] as const)("第 8 条：小文件里的接口$name，check:openapi 红，写明是哪个接口", async ({ variant }) => {
  const result = await check(variant, await oldDocument());
  expect(result.ok).toBe(false);
  expect(result.report).toContain("workGroups.partProbe");
});

it("第 8 条：旧的大文件里的接口跟提交的文档对不上，照旧红", async () => {
  const committed = await oldDocument();
  const result = await check("complete", committed.replace("orca-board API", "hand-edited title"));
  expect(result.ok).toBe(false);
  expect(result.report).toContain("docs/reference/openapi.json");
});

// 验收测试：接口小文件的合并、查重和报错，全在内存里测。
// 待实现（同目录 contract-parts.ts）的约定：assembleContract({ contract, commonSchemas }, modules) 返回
// { contract, commonSchemas, parts }；modules 是 [{ file: "<功能>/<名字>.part.ts", module }]，parts 的键是 "<功能>/<名字>"。
// 登记有错就抛，报错写明涉及的全部文件，旧的大文件写 contract.ts。
// 新模块和新导出一律运行时读取：功能没写时测试跑不过，但能过类型检查与 lint。
import { isContractProcedure, oc, type AnyContractRouter } from "@orpc/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractExports from "../index.ts";
import { readRecordProperty } from "./procedure.ts";

const { defineProcedure, listContractProcedures } = contractExports;
const PARTS_MODULE = "./contract-parts.ts";

interface PartModule {
  readonly file: string;
  readonly module: unknown;
}

function isRouter(value: unknown): value is AnyContractRouter {
  if (typeof value !== "object" || value === null) return false;
  return isContractProcedure(value) || Object.values(value).every(isRouter);
}

const RouterSchema = z.custom<AnyContractRouter>(isRouter, "不是接口清单");
const AssembledSchema = z.object({
  contract: RouterSchema,
  commonSchemas: z.record(z.string(), z.unknown()),
  parts: z.record(z.string(), z.unknown()),
});

function procedure(method: "GET" | "POST", path: `/${string}`) {
  return defineProcedure({
    method,
    path,
    summary: path,
    description: path,
    tags: ["work_groups"],
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  }).output(z.strictObject({ ok: z.boolean() }));
}

const BASE = {
  contract: { workGroups: { list: procedure("GET", "/work-groups"), start: procedure("POST", "/work-groups") } },
  commonSchemas: { WorkGroup: { schema: z.strictObject({ id: z.string() }) } },
};

function partModule(file: string, part: unknown): PartModule {
  return { file, module: { part } };
}

async function loadAssemble(): Promise<(base: unknown, modules: readonly PartModule[]) => unknown> {
  const loaded: unknown = await import(PARTS_MODULE);
  const assemble: unknown = readRecordProperty(loaded, "assembleContract");
  if (typeof assemble !== "function") throw new Error(`${PARTS_MODULE} 没有导出函数 assembleContract`);
  return (base, modules) => {
    const result: unknown = Reflect.apply(assemble, undefined, [base, modules]);
    return result;
  };
}

async function assembled(modules: readonly PartModule[], base: unknown = BASE): Promise<z.infer<typeof AssembledSchema>> {
  return AssembledSchema.parse((await loadAssemble())(base, modules));
}

async function assembleError(modules: readonly PartModule[]): Promise<string> {
  const assemble = await loadAssemble();
  try {
    assemble(BASE, modules);
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
  return "<没有报错>";
}

function keyPaths(router: AnyContractRouter): string[] {
  return listContractProcedures(router).map((entry) => entry.keyPath);
}

it("第 3 条：往已有的一组里加接口，原来的都还在；新的一组、公共结构、parts 也都收进来，传进去的旧清单不被改动", async () => {
  const probePart = {
    contract: { workGroups: { probe: procedure("GET", "/work-groups/probe") } },
    commonSchemas: { Probe: { schema: z.strictObject({ probe: z.boolean() }) } },
    values: { PROBE_LIMIT: 7 },
  };
  const memoPart = { contract: { memos: { list: procedure("GET", "/memos") } } };
  const result = await assembled([
    partModule("config/memos.part.ts", memoPart),
    partModule("work-groups/probe.part.ts", probePart),
  ]);

  expect(keyPaths(result.contract)).toEqual(["memos.list", "workGroups.list", "workGroups.probe", "workGroups.start"]);
  expect(Object.keys(result.commonSchemas).sort()).toEqual(["Probe", "WorkGroup"]);
  expect(Object.keys(result.parts).sort()).toEqual(["config/memos", "work-groups/probe"]);
  expect(result.parts["work-groups/probe"]).toBe(probePart);
  expect(keyPaths(BASE.contract)).toEqual(["workGroups.list", "workGroups.start"]);
  expect(Object.keys(BASE.commonSchemas)).toEqual(["WorkGroup"]);
});

it("第 3 条：两份小文件往同一组里各加一个接口，三边的都在", async () => {
  const result = await assembled([
    partModule("work-groups/one.part.ts", { contract: { workGroups: { one: procedure("GET", "/work-groups/one") } } }),
    partModule("work-groups/two.part.ts", { contract: { workGroups: { two: procedure("GET", "/work-groups/two") } } }),
  ]);
  expect(keyPaths(result.contract)).toEqual(["workGroups.list", "workGroups.one", "workGroups.start", "workGroups.two"]);
});

it("第 2 条：一份小文件都没有时，合起来的就是旧的大文件里那些：接口、版本号、公共结构都不变", async () => {
  const baseContract = RouterSchema.parse(readRecordProperty(contractExports, "baseContract"));
  const baseSchemas = z
    .record(z.string(), z.unknown())
    .parse(readRecordProperty(contractExports, "BASE_CONTRACT_COMMON_SCHEMAS"));
  const result = await assembled([], { contract: baseContract, commonSchemas: baseSchemas });

  expect(keyPaths(baseContract)).toContain("workGroups.start");
  expect(keyPaths(result.contract)).toEqual(keyPaths(baseContract));
  expect(contractExports.computeContractVersion(result.contract)).toBe(contractExports.computeContractVersion(baseContract));
  expect(result.commonSchemas).toEqual(baseSchemas);
  expect(result.parts).toEqual({});
});

const PROBE = "work-groups/probe.part.ts";
const OTHER = "agents/other.part.ts";
const schemaPart = (key: string, name: string): unknown => ({
  contract: { [key]: { get: procedure("GET", `/${key}`) } },
  commonSchemas: { [name]: { schema: z.string() } },
});

// 每行：毛病、登记的小文件、报错里必须写到的文件和重复的那个名字。
const REJECTED: readonly (readonly [name: string, modules: readonly PartModule[], mentions: readonly string[]])[] = [
  ["接口名跟旧的大文件重复", [partModule(PROBE, { contract: { workGroups: { list: procedure("GET", "/probe") } } })],
    [PROBE, "contract.ts", "workGroups.list"]],
  ["接口名在两份小文件里重复", [
    partModule(OTHER, { contract: { workGroups: { probe: procedure("GET", "/one") } } }),
    partModule(PROBE, { contract: { workGroups: { probe: procedure("GET", "/two") } } }),
  ], [OTHER, PROBE, "workGroups.probe"]],
  ["拿一个接口占了旧的大文件里一整组的名字", [partModule(PROBE, { contract: { workGroups: procedure("GET", "/probe") } })],
    [PROBE, "contract.ts", "workGroups"]],
  ["方法加路径跟旧的大文件重复", [partModule(PROBE, { contract: { workGroups: { probe: procedure("GET", "/work-groups") } } })],
    [PROBE, "contract.ts", "GET", "/work-groups"]],
  ["方法加路径在两份小文件里重复", [
    partModule(OTHER, { contract: { agents: { probe: procedure("POST", "/same") } } }),
    partModule(PROBE, { contract: { workGroups: { probe: procedure("POST", "/same") } } }),
  ], [OTHER, PROBE, "POST", "/same"]],
  ["公共结构名跟旧的大文件重复", [partModule(PROBE, schemaPart("probe", "WorkGroup"))], [PROBE, "contract.ts", "WorkGroup"]],
  ["公共结构名在两份小文件里重复", [partModule(OTHER, schemaPart("one", "Same")), partModule(PROBE, schemaPart("two", "Same"))],
    [OTHER, PROBE, "Same"]],
  ["没导出 part", [{ file: PROBE, module: { parts: { contract: {} } } }], [PROBE]],
  ["part 是空的", [partModule(PROBE, null)], [PROBE]],
  ["part 里没有 contract", [partModule(PROBE, { commonSchemas: {} })], [PROBE]],
  ["contract 里放的不是接口", [partModule(PROBE, { contract: { workGroups: { probe: "GET /probe" } } })], [PROBE]],
];

it.each(REJECTED.map(([name, modules, mentions]) => ({ name, modules, mentions })))("第 4 条：$name，当场报错并写明是哪几份文件", async ({ modules, mentions }) => {
  const message = await assembleError(modules);
  expect(mentions.filter((text) => !message.includes(text)), `报错里没写到的；报错原文：${message}`).toEqual([]);
});

it("第 4 条：同一个路径换一种方法不算重复", async () => {
  const part = { contract: { workGroups: { clear: procedure("POST", "/work-groups/probe"), probe: procedure("GET", "/work-groups/probe") } } };
  const result = await assembled([partModule(PROBE, part)]);
  expect(keyPaths(result.contract)).toEqual(["workGroups.clear", "workGroups.list", "workGroups.probe", "workGroups.start"]);
});

it("路径参数名不同也按同一条路由判重", async () => {
  const modules = [
    partModule(OTHER, { contract: { agents: { one: procedure("GET", "/items/{id}") } } }),
    partModule(PROBE, { contract: { workGroups: { two: procedure("GET", "/items/{name}") } } }),
  ];
  const message = await assembleError(modules);
  expect([OTHER, PROBE, "GET", "/items/{name}"].filter((text) => !message.includes(text))).toEqual([]);
});

it("缺少路由路径的接口在合并阶段跳过，留给 openapi 检查报", async () => {
  const pathless = oc.output(z.strictObject({ ok: z.boolean() }));
  const result = await assembled([partModule(PROBE, { contract: { workGroups: { pathless } } })]);
  expect(keyPaths(result.contract)).toContain("workGroups.pathless");
});

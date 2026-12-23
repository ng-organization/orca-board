import { expect, it } from "vitest";
import { z } from "zod";
import { defineContractPart, type ContractPartModule } from "./contract-part.ts";
import { assembleContract } from "./contract-parts.ts";
import { defineProcedure } from "./procedure.ts";

function procedure(path: `/${string}`) {
  return defineProcedure({
    method: "GET",
    path,
    summary: path,
    description: path,
    tags: ["work_groups"],
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  }).output(z.strictObject({ ok: z.boolean() }));
}

const BASE = { contract: { workGroups: { get: procedure("/work-groups/{groupId}") } }, commonSchemas: {} };
const FILE = "work-groups/probe.part.ts";
const contract = { workGroups: { probe: procedure("/work-groups/probe") } };

function assembleOne(part: unknown): unknown {
  const modules: readonly ContractPartModule[] = [{ file: FILE, module: { part } }];
  return assembleContract(BASE, modules);
}

it("没有小文件时原样返回旧的清单，不另造一份", () => {
  expect(assembleContract(BASE, []).contract).toBe(BASE.contract);
});

it("defineContractPart 原样返回，写对的小文件收得进来", () => {
  const part = { contract, cliAliases: { "workGroups.probe": [["probe"]] }, values: { LIMIT: 7 } };
  expect(defineContractPart(part)).toBe(part);
  expect(assembleOne(part)).toMatchObject({ parts: { "work-groups/probe": { values: { LIMIT: 7 } } } });
});

it("字段名写错：报错写明文件和那个字段", () => {
  expect(() => assembleOne({ contract, cliAlias: {} })).toThrow(new RegExp(`${FILE}[^]*cliAlias`, "u"));
});

it.each([
  { name: "别名", extra: { cliAliases: { "workGroups.get": [["get"]] } }, key: "workGroups.get" },
  { name: "说明词典键", extra: { cliSummaryKeys: { "workGroups.prob": "cli.help.command.doctor" } }, key: "workGroups.prob" },
])("$name写到了别人的或不存在的接口上：报错写明文件和接口名", ({ extra, key }) => {
  expect(() => assembleOne({ contract, ...extra })).toThrow(new RegExp(`${FILE}.*${key.replace(".", "\\.")}`, "u"));
});

it("路径参数只是名字不同，也算同一条路由", () => {
  const clash = { workGroups: { find: procedure("/work-groups/{name}") } };
  expect(() => assembleOne({ contract: clash })).toThrow(`Route "GET /work-groups/{name}" is registered more than once: contract.ts and ${FILE}`);
});

it("一个接口占了两份文件都在用的组名：三份文件都写出来", () => {
  const modules: readonly ContractPartModule[] = [
    { file: "agents/one.part.ts", module: { part: { contract } } },
    { file: "gh/two.part.ts", module: { part: { contract: { workGroups: procedure("/two") } } } },
  ];
  expect(() => assembleContract(BASE, modules)).toThrow("contract.ts and agents/one.part.ts and gh/two.part.ts");
});

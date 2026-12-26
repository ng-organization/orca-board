import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../index.ts";

// #859 预写测试（M4 · 账号短名按机器 id 绑定与薄适配 · 契约部分）。测试即约定，工单没写死的地方这样定：
// - 从 @orca-board/contract 公开入口导出：AccountSwapAdapterSchema、AccountBindingEntrySchema、
//   AccountBindingTableSchema、resolveAccountBinding、wrapCommandWithAccountBinding；定义放在
//   packages/contract/src/config/ 下（文件名不限）。预写时这些导出还不存在，所以一律按名字现取。
// - 绑定条目字段用 camelCase：machineId、accountAlias、adapter、accountRef?、command?、extraArgs?；
//   command 是单个可执行名（字符串），extraArgs 是字符串数组。
// - resolveAccountBinding({ bindings, machineId, accountAlias?, machineDisplayName? })
//   返回命中的那条绑定，没命中返回 null 或 undefined；machineDisplayName 只是机器显示名，解析时必须忽略。
// - wrapCommandWithAccountBinding({ bindings, machineId, accountAlias?, machineDisplayName?, innerCommand,
//   innerArgs, swapToolAvailable? }) 返回 { argv: string[], usedDefaultAccount: boolean }。
// - bindings 一律传 AccountBindingTableSchema 解析后的结果。

const EXPECTED_EXPORTS = [
  "AccountSwapAdapterSchema",
  "AccountBindingEntrySchema",
  "AccountBindingTableSchema",
  "resolveAccountBinding",
  "wrapCommandWithAccountBinding",
] as const;

const REMOTE_A = "mach-7f3a9c";
const REMOTE_B = "mach-2b81d0";
const UNBOUND_REMOTE = "mach-c4e5f6";
const CLAUDE_ARGS = ["--model", "claude-opus-5-5"] as const;
const AGY_ARGS = ["--model", "gemini-helium-high", "--mode", "auto"] as const;

const SafeParseResultSchema = z.object({ success: z.boolean(), data: z.unknown().optional(), error: z.unknown().optional() });
const WrapResultSchema = z.object({ argv: z.array(z.string()), usedDefaultAccount: z.boolean() });
const ResolvedBindingSchema = z
  .object({
    machineId: z.string(),
    accountAlias: z.string(),
    adapter: z.string(),
    accountRef: z.string().optional(),
    command: z.string().optional(),
    extraArgs: z.array(z.string()).optional(),
  })
  .nullish();

type Row = Readonly<Record<string, unknown>>;

function exported(name: string): unknown {
  const value: unknown = Reflect.get(contract, name);
  if (value === undefined) throw new Error(`@orca-board/contract 没有导出 ${name}`);
  return value;
}

function callExport(name: string, input: Row): unknown {
  const fn = exported(name);
  if (typeof fn !== "function") throw new Error(`${name} 不是函数`);
  const result: unknown = Reflect.apply(fn, undefined, [input]);
  return result;
}

function safeParse(schemaName: string, input: unknown): z.infer<typeof SafeParseResultSchema> {
  const schema = exported(schemaName);
  if (typeof schema !== "object" || schema === null) throw new Error(`${schemaName} 不是 Zod 契约`);
  const parse: unknown = Reflect.get(schema, "safeParse");
  if (typeof parse !== "function") throw new Error(`${schemaName} 没有 safeParse`);
  const result: unknown = Reflect.apply(parse, schema, [input]);
  return SafeParseResultSchema.parse(result);
}

const accepts = (schemaName: string, input: unknown): boolean => safeParse(schemaName, input).success;

function parseTable(rows: readonly Row[]): unknown {
  const result = safeParse("AccountBindingTableSchema", rows);
  if (!result.success) throw new Error(`AccountBindingTableSchema 拒收了合法绑定表：${JSON.stringify(result.error)}`);
  return result.data;
}

const BINDING_ROWS: readonly Row[] = [
  { machineId: "m1", accountAlias: "claude-ultra", adapter: "cswap", accountRef: "3" },
  { machineId: REMOTE_A, accountAlias: "claude-ultra", adapter: "cswap", accountRef: "1", extraArgs: ["--quiet"] },
  { machineId: REMOTE_B, accountAlias: "claude-ultra", adapter: "custom", command: "acct-run", extraArgs: ["--slot", "b"] },
  { machineId: "m1", accountAlias: "agy-helium", adapter: "agy_swap", accountRef: "5", extraArgs: ["--no-failover"] },
  { machineId: REMOTE_A, accountAlias: "agy-helium", adapter: "agy_swap", command: "agy-swap-next", accountRef: "8" },
  { machineId: REMOTE_B, accountAlias: "agy-helium", adapter: "default" },
];

function resolve(query: Row): z.infer<typeof ResolvedBindingSchema> {
  return ResolvedBindingSchema.parse(callExport("resolveAccountBinding", { bindings: parseTable(BINDING_ROWS), ...query }));
}

function wrap(query: Row): z.infer<typeof WrapResultSchema> {
  return WrapResultSchema.parse(callExport("wrapCommandWithAccountBinding", { bindings: parseTable(BINDING_ROWS), ...query }));
}

async function configProductionFiles(): Promise<readonly { readonly file: string; readonly text: string }[]> {
  const dir = join(import.meta.dirname, ".");
  const names = (await readdir(dir)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  return Promise.all(names.map(async (file) => ({ file, text: await readFile(join(dir, file), "utf8") })));
}

const NODE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](?:node:[^"']+|fs|fs\/promises|path|os|child_process|crypto|url|util|process)["']/mu;

describe("验收 1：契约纯度与导出名", () => {
  it("验收1-公开入口导出 5 个约定名字，并且都定义在 config/ 下不引 node:* 的正式代码里", async () => {
    const exportsRecord: Readonly<Record<string, unknown>> = contract;
    const missing = EXPECTED_EXPORTS.filter((name) => exportsRecord[name] === undefined);
    expect(missing, "@orca-board/contract 缺这些导出").toEqual([]);
    const files = await configProductionFiles();
    for (const name of EXPECTED_EXPORTS) {
      const definition = new RegExp(`\\bexport\\s+(?:const|function)\\s+${name}\\b`, "u");
      expect(files.filter(({ text }) => definition.test(text)).map(({ file }) => file), `${name} 应定义在 config/ 下`).toHaveLength(1);
    }
    expect(files.filter(({ text }) => NODE_IMPORT.test(text)).map(({ file }) => file)).toEqual([]);
  });
});

describe("验收 2：绑定表校验", () => {
  it("验收2-AccountSwapAdapterSchema 只收 cswap / agy_swap / custom / default", () => {
    for (const adapter of ["cswap", "agy_swap", "custom", "default"]) expect(accepts("AccountSwapAdapterSchema", adapter), adapter).toBe(true);
    for (const adapter of ["agy-swap", "shell", "", "CSWAP"]) expect(accepts("AccountSwapAdapterSchema", adapter), adapter).toBe(false);
  });

  it("验收2-合法 m1 与远端稳定 machineId 都收，语义短名不收纯数字与非法字符", () => {
    expect(BINDING_ROWS.filter((row) => !accepts("AccountBindingEntrySchema", row))).toEqual([]);
    const base = { accountAlias: "claude-ultra", adapter: "cswap", accountRef: "3" };
    for (const machineId of ["", " ", "build box", "box/1", "box;rm", "m1 ", "box\n1"]) {
      expect(accepts("AccountBindingEntrySchema", { ...base, machineId }), JSON.stringify(machineId)).toBe(false);
    }
    for (const accountAlias of ["3", "42", "", "claude ultra", "agy/helium", "-claude"]) {
      expect(accepts("AccountBindingEntrySchema", { ...base, machineId: "m1", accountAlias }), JSON.stringify(accountAlias)).toBe(false);
    }
  });

  it.each([
    { label: "cswap 缺 accountRef", row: { adapter: "cswap" } },
    { label: "cswap 的 accountRef 为空串", row: { adapter: "cswap", accountRef: "" } },
    { label: "cswap 的 accountRef 含空白", row: { adapter: "cswap", accountRef: "3 4" } },
    { label: "agy_swap 缺 accountRef", row: { adapter: "agy_swap", extraArgs: ["--no-failover"] } },
    { label: "agy_swap 的 accountRef 含控制字符", row: { adapter: "agy_swap", accountRef: "5\t6" } },
    { label: "custom 缺 command", row: { adapter: "custom", extraArgs: ["--slot", "b"] } },
    { label: "custom 的 command 为空串", row: { adapter: "custom", command: "" } },
    { label: "default 带 accountRef", row: { adapter: "default", accountRef: "3" } },
    { label: "未知字段 machineName", row: { adapter: "cswap", accountRef: "3", machineName: "studio" } },
  ])("验收2-$label 时校验拒绝", ({ row }) => {
    expect(accepts("AccountBindingEntrySchema", { machineId: "m1", accountAlias: "claude-ultra", ...row })).toBe(false);
  });

  it("验收2-同一 (machineId, accountAlias) 重复声明时绑定表校验拒绝，换机器或换短名都可以", () => {
    const first = { machineId: REMOTE_A, accountAlias: "claude-ultra", adapter: "cswap", accountRef: "1" };
    expect(accepts("AccountBindingTableSchema", [first, { ...first, accountRef: "2" }])).toBe(false);
    expect(accepts("AccountBindingTableSchema", [first, { machineId: REMOTE_A, accountAlias: "claude-ultra", adapter: "default" }])).toBe(false);
    expect(accepts("AccountBindingTableSchema", [first, { ...first, machineId: "m1" }])).toBe(true);
    expect(accepts("AccountBindingTableSchema", [first, { ...first, accountAlias: "claude-max" }])).toBe(true);
    expect(accepts("AccountBindingTableSchema", [])).toBe(true);
  });
});

describe("验收 2：按机器 id 稳定解析", () => {
  it("验收2-同一短名在 m1 与两台远端各自解析到不同的 accountRef / 适配器", () => {
    const picked = ["m1", REMOTE_A, REMOTE_B].map((machineId) => resolve({ machineId, accountAlias: "claude-ultra" }));
    expect(picked.map((entry) => [entry?.machineId, entry?.adapter, entry?.accountRef ?? entry?.command])).toEqual([
      ["m1", "cswap", "3"],
      [REMOTE_A, "cswap", "1"],
      [REMOTE_B, "custom", "acct-run"],
    ]);
  });

  it("验收2-只认 machineId：显示名改了、或显示名正好等于别台机器的 id，解析结果都不变", () => {
    const query = { machineId: REMOTE_A, accountAlias: "claude-ultra" };
    const before = resolve({ ...query, machineDisplayName: "studio-old" });
    expect(before?.accountRef).toBe("1");
    expect(resolve({ ...query, machineDisplayName: "studio-new" })).toEqual(before);
    expect(resolve({ ...query, machineDisplayName: REMOTE_B })).toEqual(before);
    expect(wrap({ ...query, machineDisplayName: "studio-new", innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] }))
      .toEqual(wrap({ ...query, machineDisplayName: "studio-old", innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] }));
  });

  it("验收2-拿显示名当 machineId 查不到绑定，短名不跨机器借用", () => {
    expect(resolve({ machineId: "studio-new", accountAlias: "claude-ultra", machineDisplayName: "studio-new" }) ?? null).toBeNull();
    expect(resolve({ machineId: UNBOUND_REMOTE, accountAlias: "claude-ultra" }) ?? null).toBeNull();
    expect(resolve({ machineId: "m1", accountAlias: "claude-max" }) ?? null).toBeNull();
    expect(resolve({ machineId: "m1" }) ?? null).toBeNull();
  });
});

describe("验收 3：薄适配生成纯 argv", () => {
  it("验收3-cswap 生成 [cswap, run, ref, ...extraArgs, --, ...innerArgs]，不带 innerCommand", () => {
    expect(wrap({ machineId: "m1", accountAlias: "claude-ultra", innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] })).toEqual({
      argv: ["cswap", "run", "3", "--", ...CLAUDE_ARGS],
      usedDefaultAccount: false,
    });
    expect(wrap({ machineId: REMOTE_A, accountAlias: "claude-ultra", innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] })).toEqual({
      argv: ["cswap", "run", "1", "--quiet", "--", ...CLAUDE_ARGS],
      usedDefaultAccount: false,
    });
  });

  it("验收3-agy_swap 生成 [agy-swap, run, ref, ...extraArgs, --, ...innerArgs]，显式 command 覆盖默认名", () => {
    expect(wrap({ machineId: "m1", accountAlias: "agy-helium", innerCommand: "agy", innerArgs: [...AGY_ARGS] })).toEqual({
      argv: ["agy-swap", "run", "5", "--no-failover", "--", ...AGY_ARGS],
      usedDefaultAccount: false,
    });
    expect(wrap({ machineId: REMOTE_A, accountAlias: "agy-helium", innerCommand: "agy", innerArgs: [...AGY_ARGS] }).argv).toEqual([
      "agy-swap-next", "run", "8", "--no-failover", "--", ...AGY_ARGS,
    ]);
  });

  it("验收3-custom 生成 [command, ...extraArgs, --, innerCommand, ...innerArgs]，带空格引号的参数原样各占一格", () => {
    const tricky = ["--prompt", 'fix "bug" && echo $HOME; rm -rf x', "a b"];
    expect(wrap({ machineId: REMOTE_B, accountAlias: "claude-ultra", innerCommand: "claude", innerArgs: tricky })).toEqual({
      argv: ["acct-run", "--slot", "b", "--", "claude", ...tricky],
      usedDefaultAccount: false,
    });
    expect(wrap({ machineId: "m1", accountAlias: "claude-ultra", innerCommand: "claude", innerArgs: tricky }).argv).toEqual([
      "cswap", "run", "3", "--", ...tricky,
    ]);
  });
});

describe("验收 4：没有换号工具或没有绑定时退回默认账号", () => {
  it.each([
    { label: "没指定 accountAlias", query: { machineId: "m1" } },
    { label: "该机器没有这条绑定", query: { machineId: UNBOUND_REMOTE, accountAlias: "claude-ultra" } },
    { label: "该短名在本机没有绑定", query: { machineId: "m1", accountAlias: "claude-max" } },
    { label: "绑定是 adapter = default", query: { machineId: REMOTE_B, accountAlias: "agy-helium" } },
    { label: "cswap 绑定但设备没装换号工具", query: { machineId: "m1", accountAlias: "claude-ultra", swapToolAvailable: false } },
    { label: "custom 绑定但设备没装换号工具", query: { machineId: REMOTE_B, accountAlias: "claude-ultra", swapToolAvailable: false } },
  ])("验收4-$label 时直接返回 [innerCommand, ...innerArgs] 并标 usedDefaultAccount", ({ query }) => {
    expect(wrap({ ...query, innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] })).toEqual({
      argv: ["claude", ...CLAUDE_ARGS],
      usedDefaultAccount: true,
    });
  });

  it("验收4-空绑定表一律退回默认账号；显式 swapToolAvailable: true 仍按绑定包装", () => {
    const empty = WrapResultSchema.parse(callExport("wrapCommandWithAccountBinding", {
      bindings: parseTable([]), machineId: "m1", accountAlias: "claude-ultra", innerCommand: "agy", innerArgs: [...AGY_ARGS],
    }));
    expect(empty).toEqual({ argv: ["agy", ...AGY_ARGS], usedDefaultAccount: true });
    expect(wrap({ machineId: "m1", accountAlias: "claude-ultra", swapToolAvailable: true, innerCommand: "claude", innerArgs: [] })).toEqual({
      argv: ["cswap", "run", "3", "--"],
      usedDefaultAccount: false,
    });
  });
});

it("角色本身没有配置账号时，即使开了借号也不检查可借账号的命令", () => {
  const program = {
    id: "claude",
    mode: "cli" as const,
    adapter: "builtin:claude_code" as const,
    command: ["wrong-tool"],
    modelCheckCommand: undefined,
  };
  const bindings = contract.AccountBindingTableSchema.parse([{ machineId: "m1", accountAlias: "spare", adapter: "cswap", accountRef: "9", lendable: true }]);
  expect(contract.findAccountCommandProblems(program, { accountAlias: undefined, allowBorrowExpiring: true }, bindings)).toEqual([]);
  expect(contract.findAccountCommandProblems(program, { accountAlias: "own", allowBorrowExpiring: true }, bindings)).toHaveLength(1);
});

// #1045 验收测试（标准 1 账号池与绑定配置校验、标准 2 本机 m1 ≡ localCoreId 重复绑定报错）。测试即约定，小单没写死的地方这样定：
// - 本机覆盖照旧经 loadOrchestrationConfig({ localOverrideToml, localOverridePath }) 读入；报错沿用 OrchestrationConfigError.issues，
//   source 是 localOverridePath，line 是出错那一行（单行数组写法），只要求能在 issues 里找到一条 source + line 都对上的。
// - 角色 account_alias 加载后可以仍是原样（字符串或数组），测试按「字符串视为单元素列表」比对顺序。
// - 新角色字段加载后叫 accountSelectionStrategy / allowBorrowExpiring；绑定新字段叫 lendable。
// - 本机核心编号经 loadOrchestrationConfig 的 options.localCoreId 传入；同一短名在本机同时以 "m1" 和 localCoreId 绑定时，
//   报在后出现的那一块 [[account_bindings]] 范围内。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OrchestrationConfigError, loadOrchestrationConfig, type LoadedOrchestrationConfig } from "../index.ts";

const SOURCE = "/virtual/orca-1045/orchestration.toml";
const LOCAL_CORE_ID = "core-local-1";
const BINDING_HEADER = "[[account_bindings]]";
const AliasListSchema = z.union([z.string().transform((alias) => [alias]), z.array(z.string())]);

function quoted(aliases: readonly string[]): string {
  return `[${aliases.map((alias) => `"${alias}"`).join(", ")}]`;
}

function aliasRange(count: number): readonly string[] {
  return [...Array(count).keys()].map((i) => `agy-n${String(i + 1)}`);
}

function workerToml(lines: readonly string[]): string {
  return ["# local override", "", "[roles.worker]", ...lines, ""].join("\n");
}

function bindingsToml(blocks: readonly (readonly string[])[]): string {
  return ["# local override", "", ...blocks.flatMap((lines) => [BINDING_HEADER, ...lines, ""])].join("\n");
}

async function load(text: string, localCoreId?: string): Promise<LoadedOrchestrationConfig> {
  const options = { localOverrideToml: text, localOverridePath: SOURCE, ...(localCoreId !== undefined ? { localCoreId } : {}) };
  return loadOrchestrationConfig(options);
}

async function loadError(text: string, localCoreId?: string): Promise<OrchestrationConfigError> {
  try {
    await load(text, localCoreId);
  } catch (error: unknown) {
    if (error instanceof OrchestrationConfigError) return error;
    throw error;
  }
  throw new Error("预期抛出 OrchestrationConfigError，实际加载成功");
}

function lineOf(text: string, needle: string): number {
  const index = text.split("\n").indexOf(needle);
  if (index < 0) throw new Error(`测试数据里找不到 ${needle}`);
  return index + 1;
}

function sourceLines(error: OrchestrationConfigError): readonly number[] {
  return error.issues.flatMap((issue) => (issue.source === SOURCE && issue.line !== null ? [issue.line] : []));
}

async function workerAliases(text: string): Promise<readonly string[]> {
  const worker = (await load(text)).roles.find((role) => role.id === "worker");
  return AliasListSchema.parse(worker?.accountAlias);
}

describe("标准 1：角色 account_alias 支持单个字符串与有序数组", () => {
  it("标准 1 数组按声明顺序加载，单个字符串照旧可用", async () => {
    expect(await workerAliases(workerToml(['account_alias = ["agy-c", "agy-a", "agy-b"]']))).toEqual(["agy-c", "agy-a", "agy-b"]);
    expect(await workerAliases(workerToml(['account_alias = "agy-a"']))).toEqual(["agy-a"]);
  });

  it("标准 1 数组最多 32 项：32 项能加载", async () => {
    expect(await workerAliases(workerToml([`account_alias = ${quoted(aliasRange(32))}`]))).toHaveLength(32);
  });

  it("标准 1 gemini_app 角色只配 1 个号时能加载", async () => {
    const text = workerToml(['invocation = "gemini_app"', 'ai_program = "gemini_app"', 'account_alias = ["gem-a"]']);
    expect(await workerAliases(text)).toEqual(["gem-a"]);
  });

  it("标准 1 新角色字段 account_selection_strategy / allow_borrow_expiring 能加载", async () => {
    const config = await load(workerToml(['account_alias = ["agy-a", "agy-b"]', 'account_selection_strategy = "ordered_first_available"', "allow_borrow_expiring = true"]));
    expect(config.roles.find((role) => role.id === "worker")).toEqual(expect.objectContaining({
      accountSelectionStrategy: "ordered_first_available", allowBorrowExpiring: true,
    }));
  });
});

const INVALID_ROLE_CASES: readonly { readonly label: string; readonly lines: readonly string[]; readonly at: string }[] = [
  { label: "空数组", lines: ["account_alias = []"], at: "account_alias = []" },
  { label: "重复短名", lines: ['account_alias = ["agy-a", "agy-b", "agy-a"]'], at: 'account_alias = ["agy-a", "agy-b", "agy-a"]' },
  { label: "数组里有数字短名", lines: ['account_alias = ["agy-a", "7"]'], at: 'account_alias = ["agy-a", "7"]' },
  { label: "超过 32 项", lines: [`account_alias = ${quoted(aliasRange(33))}`], at: `account_alias = ${quoted(aliasRange(33))}` },
  {
    label: "gemini_app 角色配多号",
    lines: ['invocation = "gemini_app"', 'ai_program = "gemini_app"', 'account_alias = ["gem-a", "gem-b"]'],
    at: 'account_alias = ["gem-a", "gem-b"]',
  },
];

describe("标准 1：非法账号池配置抛 OrchestrationConfigError 并报精确行号", () => {
  it.each(INVALID_ROLE_CASES)("标准 1 角色 account_alias $label", async ({ lines, at }) => {
    const text = workerToml(lines);
    const error = await loadError(text);
    expect(sourceLines(error), JSON.stringify(error.issues)).toContain(lineOf(text, at));
  });
});

const M1_AGY = ['machine_id = "m1"', 'account_alias = "agy-a"', 'adapter = "agy_swap"', 'account_ref = "5"'];

const INVALID_BINDING_CASES: readonly { readonly label: string; readonly lines: readonly string[] }[] = [
  { label: "cswap 的 extra_args 含 --", lines: ['machine_id = "m1"', 'account_alias = "claude-a"', 'adapter = "cswap"', 'account_ref = "1"', 'extra_args = ["--", "x"]'] },
  { label: "custom 的 extra_args 含 --", lines: ['machine_id = "m1"', 'account_alias = "acct-a"', 'adapter = "custom"', 'command = "acct-run"', 'extra_args = ["--slot", "--"]'] },
  { label: "agy_swap 的 extra_args 含 --", lines: [...M1_AGY, 'extra_args = ["--verbose", "--"]'] },
  { label: "agy_swap 的 extra_args 含 --strategy", lines: [...M1_AGY, 'extra_args = ["--strategy", "quota"]'] },
  { label: "agy_swap 的 extra_args 含 --strategy=...", lines: [...M1_AGY, 'extra_args = ["--strategy=quota"]'] },
];

describe("标准 1：绑定 extra_args 非法时报精确行号", () => {
  it.each(INVALID_BINDING_CASES)("标准 1 $label → 报在 extra_args 那一行", async ({ lines }) => {
    const text = bindingsToml([lines]);
    const extraLine = lines.find((line) => line.startsWith("extra_args")) ?? "";
    const error = await loadError(text);
    expect(sourceLines(error), JSON.stringify(error.issues)).toContain(lineOf(text, extraLine));
  });

  it("标准 1 agy_swap 显式写 --require-session 与 lendable = true 能加载", async () => {
    const config = await load(bindingsToml([[...M1_AGY, 'extra_args = ["--require-session"]', "lendable = true"]]));
    expect(config.accountBindings).toEqual([expect.objectContaining({ extraArgs: ["--require-session"], lendable: true })]);
  });
});

describe("标准 2：本机 m1 与 localCoreId 对同一短名各声明一条绑定时判重复", () => {
  const local = [`machine_id = "${LOCAL_CORE_ID}"`, 'account_alias = "agy-a"', 'adapter = "agy_swap"', 'account_ref = "5"'];

  it("标准 2 options.localCoreId 等于其中一条的 machine_id 时报重复，行号落在后一块", async () => {
    const text = bindingsToml([M1_AGY, local]);
    const lines = text.split("\n");
    const second = lines.lastIndexOf(BINDING_HEADER) + 1;
    const error = await loadError(text, LOCAL_CORE_ID);
    const inSecondBlock = sourceLines(error).some((line) => line >= second && line <= second + local.length);
    expect(inSecondBlock, JSON.stringify(error.issues)).toBe(true);
  });

  it("标准 2 localCoreId 是别的编号时两条绑定互不冲突", async () => {
    expect((await load(bindingsToml([M1_AGY, local]), "core-other-9")).accountBindings).toHaveLength(2);
  });
});

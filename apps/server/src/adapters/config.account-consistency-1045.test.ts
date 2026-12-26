// #1045 验收测试（标准 2：config.toml 的 [accounts.<machineId>.<provider>] 与 orchestration.toml 的 [[account_bindings]] 过渡期一致性）。
// 测试即约定，小单没写死的地方这样定：
// - 校验在 loadServerConfig 里做；它经 readFileText 读同目录的 config.toml 与 orchestration.toml（现有 [models] 角色校验已这样读）。
// - 编号对齐只看 adapter 推出的额度来源：cswap ↔ [accounts.*.claude_code]、agy_swap ↔ [accounts.*.agy]。
// - 报错抛带 issues 的错误（ConfigValidationError 或 OrchestrationConfigError 均可），某条 issue 的 source 是两份文件之一、
//   line 指向冲突的那一行：config.toml 里冲突短名那一行，或 orchestration.toml 里冲突绑定那一块。
import { basename } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "./config.ts";
import { resolveAccountNumberByShortName } from "./config-accounts.ts";

const IssuesSchema = z.array(z.object({ source: z.string(), line: z.number().int().nullable() }));
const BINDING_HEADER = "[[account_bindings]]";

interface Files {
  readonly config: string;
  readonly orchestration?: string;
}

function loadFiles(files: Files): ReturnType<typeof loadServerConfig> {
  return loadServerConfig({
    env: { ORCA_HOME: "/tmp/orca-1045-account-consistency" },
    readFileText: (filePath) => {
      const name = basename(filePath);
      if (name === "config.toml") return files.config;
      if (name === "orchestration.toml") return files.orchestration ?? null;
      return null;
    },
  });
}

function issuesOf(files: Files): z.infer<typeof IssuesSchema> {
  try {
    loadFiles(files);
  } catch (error: unknown) {
    if (!(error instanceof Error)) throw error;
    const parsed = IssuesSchema.safeParse(Reflect.get(error, "issues"));
    if (!parsed.success) throw error;
    return parsed.data;
  }
  throw new Error("预期配置校验报错，实际加载成功");
}

function lineOf(text: string, needle: string): number {
  const index = text.split("\n").indexOf(needle);
  if (index < 0) throw new Error(`测试数据里找不到 ${needle}`);
  return index + 1;
}

function bindingToml(lines: readonly string[]): string {
  return ["# local orchestration override", "", BINDING_HEADER, ...lines, ""].join("\n");
}

function pointsAt(issues: z.infer<typeof IssuesSchema>, file: "config.toml" | "orchestration.toml", low: number, high: number): boolean {
  return issues.some((issue) => basename(issue.source) === file && issue.line !== null && issue.line >= low && issue.line <= high);
}

const MISMATCH_CASES = [
  {
    label: "agy_swap 绑定与 [accounts.m1.agy] 编号不一致",
    config: ["[accounts.m1.agy]", 'agy-a = "5"'],
    binding: ['machine_id = "m1"', 'account_alias = "agy-a"', 'adapter = "agy_swap"', 'account_ref = "6"'],
    conflictLine: 'agy-a = "5"',
  },
  {
    label: "cswap 绑定与 [accounts.m1.claude_code] 编号不一致",
    config: ["[accounts.m1.claude_code]", 'claude-a = "1"'],
    binding: ['machine_id = "m1"', 'account_alias = "claude-a"', 'adapter = "cswap"', 'account_ref = "2"'],
    conflictLine: 'claude-a = "1"',
  },
] as const;

it.each(MISMATCH_CASES)("标准 2 $label 时配置校验报错并指出行号", ({ config, binding, conflictLine }) => {
  const configText = config.join("\n");
  const orchestration = bindingToml(binding);
  const issues = issuesOf({ config: configText, orchestration });
  const blockStart = lineOf(orchestration, BINDING_HEADER);
  const hitsConfig = pointsAt(issues, "config.toml", lineOf(configText, conflictLine), lineOf(configText, conflictLine));
  const hitsBinding = pointsAt(issues, "orchestration.toml", blockStart, blockStart + binding.length);
  expect(hitsConfig || hitsBinding, JSON.stringify(issues)).toBe(true);
});

it("标准 2 两张表编号一致时照常加载", () => {
  const orchestration = bindingToml(['machine_id = "m1"', 'account_alias = "agy-a"', 'adapter = "agy_swap"', 'account_ref = "5"']);
  expect(() => loadFiles({ config: ["[accounts.m1.agy]", 'agy-a = "5"'].join("\n"), orchestration })).not.toThrow();
});

it("标准 2 同一机器上同一短名同时出现在两个 provider 下时配置校验报错并指出行号", () => {
  const configText = ["[accounts.m1.claude_code]", 'shared-a = "1"', "", "[accounts.m1.agy]", 'shared-a = "2"'].join("\n");
  const issues = issuesOf({ config: configText });
  const [first, second] = [lineOf(configText, 'shared-a = "1"'), lineOf(configText, 'shared-a = "2"')];
  const hit = issues.some((issue) => basename(issue.source) === "config.toml" && (issue.line === first || issue.line === second));
  expect(hit, JSON.stringify(issues)).toBe(true);
});

it("resolveAccountNumberByShortName 拒绝原型链继承的字符串键", () => {
  const providerTable: Record<string, string> = { "own-alias": "1" };
  Object.setPrototypeOf(providerTable, { "proto-alias": "99" });
  const machineTable: { claude_code: Record<string, string>; agy?: Record<string, string> } = {
    claude_code: providerTable,
  };
  Object.setPrototypeOf(machineTable, { agy: { "proto-provider": "88" } });
  const accounts: Record<string, { claude_code?: Record<string, string>; agy?: Record<string, string> }> = {
    m1: machineTable,
  };
  Object.setPrototypeOf(accounts, { m2: { agy: { "proto-machine": "77" } } });
  expect(resolveAccountNumberByShortName(accounts, "m1", "claude_code", "own-alias")).toBe("1");
  expect(resolveAccountNumberByShortName(accounts, "m1", "claude_code", "proto-alias")).toBeNull();
  expect(resolveAccountNumberByShortName(accounts, "m1", "agy", "proto-provider")).toBeNull();
  expect(resolveAccountNumberByShortName(accounts, "m2", "agy", "proto-machine")).toBeNull();
});

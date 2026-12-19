import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contract from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  type LoadedOrchestrationConfig,
} from "../index.ts";

// #859 预写测试（M4 · 账号短名按机器 id 绑定 · 三层配置部分）。测试即约定，工单没写死的地方这样定：
// - 本机覆盖 orchestration.toml 用 [[account_bindings]] 区块，字段 snake_case：machine_id、account_alias、
//   adapter、account_ref、command、extra_args；加载结果 LoadedOrchestrationConfig.accountBindings 是
//   camelCase 绑定数组（machineId、accountAlias、adapter、accountRef、command、extraArgs）。
// - 报错沿用 OrchestrationConfigError.issues：source 是本机覆盖文件路径，path 形如
//   account_bindings.<第几块，从 0 数>.<字段>，line 是该 TOML 行号，hint 写怎么改。
// - 包装命令时调用契约的 wrapCommandWithAccountBinding（约定见 packages/contract/src/config/config.account-bindings.test.ts）。

const REMOTE_A = "mach-7f3a9c";
const REMOTE_B = "mach-2b81d0";
const CLAUDE_ARGS = ["--model", "claude-opus-5-5"] as const;
const HEADER = "[[account_bindings]]";

const M1_CLAUDE = ['machine_id = "m1"', 'account_alias = "claude-ultra"', 'adapter = "cswap"', 'account_ref = "3"'];
const REMOTE_A_CLAUDE = [`machine_id = "${REMOTE_A}"`, 'account_alias = "claude-ultra"', 'adapter = "cswap"', 'account_ref = "1"'];
const REMOTE_B_CLAUDE = [
  `machine_id = "${REMOTE_B}"`, 'account_alias = "claude-ultra"', 'adapter = "custom"', 'command = "acct-run"', 'extra_args = ["--slot", "b"]',
];
const M1_AGY = ['machine_id = "m1"', 'account_alias = "agy-helium"', 'adapter = "agy_swap"', 'account_ref = "5"', 'extra_args = ["--no-failover"]'];

const BindingListSchema = z.array(z.record(z.string(), z.unknown()));
const WrapResultSchema = z.object({ argv: z.array(z.string()), usedDefaultAccount: z.boolean() });

function accountBindingsOf(config: LoadedOrchestrationConfig): readonly Record<string, unknown>[] {
  const value: unknown = Reflect.get(config, "accountBindings");
  const parsed = BindingListSchema.safeParse(value);
  if (!parsed.success) throw new Error(`LoadedOrchestrationConfig.accountBindings 应是绑定数组，实际是 ${JSON.stringify(value)}`);
  return parsed.data;
}

function wrap(input: Readonly<Record<string, unknown>>): z.infer<typeof WrapResultSchema> {
  const fn: unknown = Reflect.get(contract, "wrapCommandWithAccountBinding");
  if (typeof fn !== "function") throw new Error("@orca-board/contract 没有导出 wrapCommandWithAccountBinding");
  return WrapResultSchema.parse(Reflect.apply(fn, undefined, [input]));
}

function bindingsToml(blocks: readonly (readonly string[])[]): string {
  return ["# local orchestration override", "", ...blocks.flatMap((lines) => [HEADER, ...lines, ""])].join("\n");
}

async function writeOverride(text: string): Promise<string> {
  const dir = await mkdtemp(join(process.env["HOME"] ?? tmpdir(), "orca-859-"));
  const file = join(dir, "orchestration.toml");
  await writeFile(file, text, "utf8");
  return file;
}

async function loadBindings(blocks: readonly (readonly string[])[]): Promise<LoadedOrchestrationConfig> {
  return loadOrchestrationConfig({ localOverridePath: await writeOverride(bindingsToml(blocks)) });
}

async function loadError(localOverridePath: string): Promise<OrchestrationConfigError> {
  try {
    await loadOrchestrationConfig({ localOverridePath });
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

function blockRange(text: string, blockIndex: number): readonly [number, number] {
  const lines = text.split("\n");
  const headers = lines.flatMap((line, index) => (line === HEADER ? [index + 1] : []));
  const start = headers[blockIndex];
  if (start === undefined) throw new Error(`测试数据里没有第 ${String(blockIndex)} 块 account_bindings`);
  return [start, (headers[blockIndex + 1] ?? lines.length + 1) - 1];
}

describe("验收 1：零默认私密数据", () => {
  it("验收1-零配置 loadOrchestrationConfig() 的 accountBindings 是空数组，默认角色全按默认账号直接运行", async () => {
    const config = await loadOrchestrationConfig();
    const bindings = accountBindingsOf(config);
    expect(bindings).toEqual([]);
    for (const role of config.roles) {
      const result = wrap({ bindings, machineId: "m1", accountAlias: role.accountAlias, innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] });
      expect(result, role.id).toEqual({ argv: ["claude", ...CLAUDE_ARGS], usedDefaultAccount: true });
    }
  });

  it("验收1-仓库默认 orchestration-tables.toml 不含账号绑定、设备 id、账号编号、邮箱或本机路径", async () => {
    const text = await readFile(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
    expect(parseToml(text)["account_bindings"] ?? []).toEqual([]);
    expect(text).not.toMatch(/^\s*\[\[?\s*account_bindings\b/mu);
    expect(text).not.toMatch(/^\s*(?:machine_id|account_ref|account_alias|extra_args)\s*=/mu);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/u);
    expect(text).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\/|[A-Za-z]:\\/u);
    const machines = [...text.matchAll(/^\s*\w*machine\w*\s*=\s*"([^"]*)"/gmu)].map((match) => match[1]);
    expect(machines.filter((machine) => machine !== "m1")).toEqual([]);
  });
});

describe("验收 2：本机覆盖按机器 id 映射", () => {
  it("验收2-本机 orchestration.toml 的 [[account_bindings]] 正常加载，同一短名在 m1 与两台远端各自映射", async () => {
    const bindings = accountBindingsOf(await loadBindings([M1_CLAUDE, REMOTE_A_CLAUDE, REMOTE_B_CLAUDE, M1_AGY]));
    expect(bindings).toHaveLength(4);
    expect(bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ machineId: "m1", accountAlias: "claude-ultra", adapter: "cswap", accountRef: "3" }),
      expect.objectContaining({ machineId: REMOTE_A, accountAlias: "claude-ultra", adapter: "cswap", accountRef: "1" }),
      expect.objectContaining({ machineId: REMOTE_B, accountAlias: "claude-ultra", adapter: "custom", command: "acct-run", extraArgs: ["--slot", "b"] }),
      expect.objectContaining({ machineId: "m1", accountAlias: "agy-helium", adapter: "agy_swap", accountRef: "5", extraArgs: ["--no-failover"] }),
    ]));
    const argvs = ["m1", REMOTE_A, REMOTE_B].map((machineId) =>
      wrap({ bindings, machineId, accountAlias: "claude-ultra", innerCommand: "claude", innerArgs: [...CLAUDE_ARGS] }).argv);
    expect(argvs).toEqual([
      ["cswap", "run", "3", "--", ...CLAUDE_ARGS],
      ["cswap", "run", "1", "--", ...CLAUDE_ARGS],
      ["acct-run", "--slot", "b", "--", "claude", ...CLAUDE_ARGS],
    ]);
  });
});

interface InvalidCase {
  readonly label: string;
  readonly blocks: readonly (readonly string[])[];
  readonly at: { readonly line: string } | { readonly block: number };
  readonly path: RegExp;
  readonly hint: RegExp;
}

const INVALID_CASES: readonly InvalidCase[] = [
  {
    label: "account_alias 写纯数字编号",
    blocks: [M1_CLAUDE, [`machine_id = "${REMOTE_A}"`, 'account_alias = "7"', 'adapter = "cswap"', 'account_ref = "1"']],
    at: { line: 'account_alias = "7"' },
    path: /^account_bindings\.1\.account_alias$/u,
    hint: /alias/iu,
  },
  {
    label: "agy_swap 缺 account_ref",
    blocks: [M1_CLAUDE, [`machine_id = "${REMOTE_A}"`, 'account_alias = "agy-helium"', 'adapter = "agy_swap"']],
    at: { block: 1 },
    path: /^account_bindings\.1\.account_ref$/u,
    hint: /account_ref/u,
  },
  {
    label: "同一 (machine_id, account_alias) 重复定义",
    blocks: [REMOTE_A_CLAUDE, M1_CLAUDE, [`machine_id = "${REMOTE_A}"`, 'account_alias = "claude-ultra"', 'adapter = "cswap"', 'account_ref = "2"']],
    at: { block: 2 },
    path: /^account_bindings\.2(?:\.|$)/u,
    hint: /machine_id[\s\S]*account_alias|account_alias[\s\S]*machine_id/u,
  },
  {
    label: "绑定里写了未知字段",
    blocks: [[...M1_CLAUDE, 'machine_name = "studio"']],
    at: { line: 'machine_name = "studio"' },
    path: /^account_bindings\.0\.machine_name$/u,
    hint: /machine_?name/iu,
  },
];

describe("验收 2：非法绑定精确报错", () => {
  it.each(INVALID_CASES)("验收2-$label 时抛 OrchestrationConfigError，带文件路径、精确 TOML 行号与修复提示", async (item) => {
    const text = bindingsToml(item.blocks);
    const file = await writeOverride(text);
    const error = await loadError(file);
    const hit = error.issues.find((issue) => issue.source === file && item.path.test(issue.path));
    expect(hit, `没有指向本机覆盖文件 ${item.path.source} 的报错：${JSON.stringify(error.issues)}`).toBeDefined();
    const [low, high] = "line" in item.at ? [lineOf(text, item.at.line), lineOf(text, item.at.line)] : blockRange(text, item.at.block);
    expect(hit?.line ?? 0).toBeGreaterThanOrEqual(low);
    expect(hit?.line ?? 0).toBeLessThanOrEqual(high);
    expect(hit?.hint).toMatch(item.hint);
    expect(error.message).toContain(`${file}:${String(hit?.line)}`);
  });
});

describe("验收 5：版本哈希覆盖账号绑定", () => {
  it("验收5-增、改 [[account_bindings]] 都会改变 version，同样内容版本稳定", async () => {
    const base = (await loadOrchestrationConfig()).version;
    const one = (await loadBindings([M1_CLAUDE])).version;
    const oneAgain = (await loadBindings([M1_CLAUDE])).version;
    const changedRef = (await loadBindings([['machine_id = "m1"', 'account_alias = "claude-ultra"', 'adapter = "cswap"', 'account_ref = "4"']])).version;
    const changedAdapter = (await loadBindings([['machine_id = "m1"', 'account_alias = "claude-ultra"', 'adapter = "default"']])).version;
    const added = (await loadBindings([M1_CLAUDE, REMOTE_A_CLAUDE])).version;
    expect(oneAgain).toBe(one);
    expect(new Set([base, one, changedRef, changedAdapter, added]).size).toBe(5);
  });
});

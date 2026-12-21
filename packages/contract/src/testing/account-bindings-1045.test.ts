// #1045 验收测试（标准 1 命令包装 argv、标准 2 统一机器键与额度来源映射）。测试即约定，小单没写死的地方这样定：
// - resolveAccountBindingForMachine(bindings, targetMachineCoreId, localCoreId, accountAlias) 从 @orca-board/contract 导出，
//   位置参数照小单原文；找不到返回 null（或 undefined）。
// - resolveQuotaProviderForAiProgram(program) 收 AiProgramEntry，返回 "claude_code" | "agy" | "codex" | null。
// 新导出一律运行时读取：功能未写时测试跑不过，但能过类型检查与 lint。
import { describe, expect, it } from "vitest";
import * as contractNamespace from "../index.ts";
import { wrapCommandWithAccountBinding, type AccountBindingTable } from "../index.ts";

const LOCAL_CORE_ID = "core-local-1";
const REMOTE_MACHINE_ID = "mach-remote-1";
const INNER_ARGS = ["--model", "gemini-4-neon-high"] as const;

function contractFunction(name: string): (...args: readonly unknown[]) => unknown {
  const exported: Readonly<Record<string, unknown>> = contractNamespace;
  const fn = exported[name];
  if (typeof fn !== "function") throw new Error(`@orca-board/contract 没有导出函数 ${name}`);
  return (...args) => {
    const result: unknown = Reflect.apply(fn, undefined, args);
    return result;
  };
}

function agyArgv(extraArgs?: readonly string[]): readonly string[] {
  const bindings: AccountBindingTable = [{
    machineId: "m1", accountAlias: "agy-a", adapter: "agy_swap", accountRef: "5",
    ...(extraArgs !== undefined ? { extraArgs: [...extraArgs] } : {}),
  }];
  return wrapCommandWithAccountBinding({
    bindings, machineId: "m1", accountAlias: "agy-a", innerCommand: "agy", innerArgs: [...INNER_ARGS],
  }).argv;
}

describe("标准 1：wrapCommandWithAccountBinding 对 agy_swap 强制 --no-failover 紧跟 run <ref>", () => {
  it.each([
    { label: "没写 extraArgs", extra: undefined, expected: [] },
    { label: "extraArgs 有其他参数", extra: ["--verbose"], expected: ["--verbose"] },
    { label: "extraArgs 已含 --no-failover（不重复）", extra: ["--verbose", "--no-failover"], expected: ["--verbose"] },
  ])("标准 1 $label → [agy-swap, run, ref, --no-failover, ...extraArgs, --, ...innerArgs]", ({ extra, expected }) => {
    expect(agyArgv(extra)).toEqual(["agy-swap", "run", "5", "--no-failover", ...expected, "--", ...INNER_ARGS]);
  });

  it("标准 1 绝不默认注入 --require-session；只有绑定显式写了才出现", () => {
    expect(agyArgv()).not.toContain("--require-session");
    expect(agyArgv(["--verbose"])).not.toContain("--require-session");
    expect(agyArgv(["--require-session"])).toEqual(["agy-swap", "run", "5", "--no-failover", "--require-session", "--", ...INNER_ARGS]);
  });
});

const BINDING_M1 = { machineId: "m1", accountAlias: "agy-a", adapter: "agy_swap", accountRef: "5" } as const;
const BINDING_LOCAL = { ...BINDING_M1, machineId: LOCAL_CORE_ID, accountRef: "6" } as const;
const BINDING_REMOTE = { ...BINDING_M1, machineId: REMOTE_MACHINE_ID, accountRef: "7" } as const;

function resolveBinding(bindings: readonly unknown[], target: string, alias: string): unknown {
  return contractFunction("resolveAccountBindingForMachine")(bindings, target, LOCAL_CORE_ID, alias);
}

describe("标准 2：resolveAccountBindingForMachine 统一本机机器键（m1 ≡ localCoreId）", () => {
  it.each([
    { label: "目标写 m1、绑定写 localCoreId", bindings: [BINDING_LOCAL], target: "m1", expected: BINDING_LOCAL },
    { label: "目标写 localCoreId、绑定写 m1", bindings: [BINDING_M1], target: LOCAL_CORE_ID, expected: BINDING_M1 },
    { label: "目标与绑定都写 m1", bindings: [BINDING_M1], target: "m1", expected: BINDING_M1 },
    { label: "远端设备只认自己的绑定", bindings: [BINDING_M1, BINDING_REMOTE], target: REMOTE_MACHINE_ID, expected: BINDING_REMOTE },
  ])("标准 2 $label 时解析到该绑定", ({ bindings, target, expected }) => {
    expect(resolveBinding(bindings, target, "agy-a")).toEqual(expect.objectContaining(expected));
  });

  it.each([
    { label: "远端目标不借用本机绑定", bindings: [BINDING_M1, BINDING_LOCAL], target: REMOTE_MACHINE_ID, alias: "agy-a" },
    { label: "短名不同", bindings: [BINDING_M1], target: "m1", alias: "agy-b" },
  ])("标准 2 $label 时解析不到", ({ bindings, target, alias }) => {
    expect(resolveBinding(bindings, target, alias) ?? null).toBeNull();
  });
});

function program(id: string, adapter: string): Record<string, unknown> {
  return {
    id, mode: adapter === "builtin:gemini_app" ? "gemini_app" : "cli", defaultMachine: "m1", adapter,
    ...(adapter === "custom" ? { command: ["my-ai", "{model}"] } : {}),
    modelVendorRules: { claude: "anthropic", gemini: "google" }, statusReporting: "osc7501",
  };
}

describe("标准 2：resolveQuotaProviderForAiProgram 严格按 adapter 映射", () => {
  it.each([
    { id: "claude_code", adapter: "builtin:claude_code", expected: "claude_code" },
    { id: "my-claude", adapter: "builtin:claude_code", expected: "claude_code" },
    { id: "gemini_cli", adapter: "builtin:agy", expected: "agy" },
    { id: "codex", adapter: "builtin:codex", expected: "codex" },
    { id: "claude_code", adapter: "custom", expected: null },
    { id: "agy", adapter: "custom", expected: null },
    { id: "gemini_app", adapter: "builtin:gemini_app", expected: null },
  ])("标准 2 program.id = $id、adapter = $adapter → $expected（不按 id 猜）", ({ id, adapter, expected }) => {
    expect(contractFunction("resolveQuotaProviderForAiProgram")(program(id, adapter))).toBe(expected);
  });
});

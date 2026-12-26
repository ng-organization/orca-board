import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../index.ts";

// #785 验收测试（编排三张表 · 契约部分）。
// 小单写明了导出名与 camelCase 字段名，但没定：角色表整体是数组还是按标识的记录、
// modelVendorRules 怎么写、inferProjectMergeMethod 返回什么形状。所以这里先找出
// 契约接受的那种写法，再在同一种写法上测验收标准写明的行为；新导出一律按名字现取，
// 预写时代码里还没有这些导出。

const OLD_ROLE_IDS = [
  "planner",
  "auditor",
  "plan_reviewer",
  "diagnostician",
  "panel_reviewer",
  "panel_synthesizer",
] as const;

interface RoleInput {
  readonly id: string;
  readonly [field: string]: unknown;
}

const SafeParseResultSchema = z.object({ success: z.boolean(), data: z.unknown().optional() });

function exported(name: string): unknown {
  const value: unknown = Reflect.get(contract, name);
  if (value === undefined) throw new Error(`@orca-board/contract 没有导出 ${name}`);
  return value;
}

function callExport(name: string, args: readonly unknown[]): unknown {
  const fn = exported(name);
  if (typeof fn !== "function") throw new Error(`${name} 不是函数`);
  const result: unknown = Reflect.apply(fn, undefined, args);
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

function accepts(schemaName: string, input: unknown): boolean {
  return safeParse(schemaName, input).success;
}

function role(id: string, layer: 1 | 2, extra: Readonly<Record<string, unknown>> = {}): RoleInput {
  return {
    id,
    layer,
    displayName: `${id} role`,
    summary: `Acts as ${id}.`,
    invocation: "cli",
    aiProgram: "claude_code",
    model: "claude-opus-5-5",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
    ...extra,
  };
}

const DEFAULT_ROLES: readonly RoleInput[] = [
  role("liaison", 1),
  role("dispatcher", 1, { canSpawnChildren: true }),
  role("verifier", 1, { aiProgram: "agy", model: "gemini-4-neon-high", mustDifferVendorFrom: ["worker"], toolPolicy: "verifier" }),
  role("lead", 2, { canSpawnChildren: true }),
  role("worker", 2, { aiProgram: "codex", model: "gpt-5.5-codex", escalateQuestionsToParent: true, toolPolicy: "worker" }),
  role("reviewer", 2, { aiProgram: "agy", model: "gemini-4-neon-high", mustDifferVendorFrom: ["worker"] }),
];

const byId = (roles: readonly RoleInput[]): Record<string, RoleInput> =>
  Object.fromEntries(roles.map((entry) => [entry.id, entry]));

const TABLE_SHAPES: readonly ((roles: readonly RoleInput[]) => unknown)[] = [
  (roles) => roles,
  byId,
  (roles) => ({ roles }),
  (roles) => ({ roles: byId(roles) }),
];

function roleTableShape(): (roles: readonly RoleInput[]) => unknown {
  const shape = TABLE_SHAPES.find((build) => accepts("RoleTableSchema", build(DEFAULT_ROLES)));
  if (shape === undefined) throw new Error("RoleTableSchema 不接受任何常见写法的默认 6 角色表");
  return shape;
}

function withRole(id: string, extra: Readonly<Record<string, unknown>>): readonly RoleInput[] {
  return DEFAULT_ROLES.map((entry) => (entry.id === id ? { ...entry, ...extra } : entry));
}

async function contractSourceTexts(): Promise<readonly { file: string; text: string }[]> {
  const root = resolve(import.meta.dirname, "..");
  const names = await readdir(root, { recursive: true });
  const files = names.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  return Promise.all(files.map(async (file) => ({ file, text: await readFile(join(root, file), "utf8") })));
}

function stringListsInExports(): readonly { name: string; values: readonly unknown[] }[] {
  const pairs: readonly [string, unknown][] = Object.entries(contract);
  return pairs.flatMap(([name, value]) => {
    if (Array.isArray(value)) return [{ name, values: value }];
    const options: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "options") : undefined;
    return Array.isArray(options) ? [{ name, values: options }] : [];
  });
}

describe("验收 1：旧角色清理与角色可扩展性", () => {
  it("验收1-packages/contract 源码里不再有第 69 条前的旧角色枚举值", async () => {
    const literal = new RegExp(`["'\`](?:${OLD_ROLE_IDS.join("|")})["'\`]`, "u");
    const offenders = (await contractSourceTexts()).filter(({ text }) => literal.test(text)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it("验收1-packages/contract 的导出列表与枚举里不再有旧角色", () => {
    const oldIds = new Set<unknown>(OLD_ROLE_IDS);
    const offenders = stringListsInExports()
      .filter(({ values }) => values.some((value) => oldIds.has(value)))
      .map(({ name }) => name);
    expect(offenders).toEqual([]);
  });

  it("验收1-代码只认死对接：LIAISON_ROLE_ID 与 RoleIdSchema / WorkGroupRoleIdSchema", () => {
    expect(exported("LIAISON_ROLE_ID")).toBe("liaison");
    for (const id of ["liaison", "security_reviewer", "lead", "a", "x-1", "a".repeat(32)]) {
      expect(accepts("RoleIdSchema", id), id).toBe(true);
    }
    for (const id of ["", "Lead", "1st", "_x", "a".repeat(33), "lead!"]) {
      expect(accepts("RoleIdSchema", id), id).toBe(false);
    }
    expect(accepts("WorkGroupRoleIdSchema", "liaison")).toBe(false);
    expect(accepts("WorkGroupRoleIdSchema", "worker")).toBe(true);
    expect(accepts("WorkGroupRoleIdSchema", "security_reviewer")).toBe(true);
    expect(accepts("WorkGroupRoleIdSchema", "Bad")).toBe(false);
  });

  it("验收1-角色表可新增自定义角色、可删非对接角色，缺对接时拒绝", () => {
    const shape = roleTableShape();
    expect(accepts("RoleTableSchema", shape([...DEFAULT_ROLES, role("security_reviewer", 2)]))).toBe(true);
    expect(accepts("RoleTableSchema", shape(DEFAULT_ROLES.filter((entry) => entry.id !== "reviewer")))).toBe(true);
    expect(accepts("RoleTableSchema", shape(DEFAULT_ROLES.filter((entry) => entry.id !== "liaison")))).toBe(false);
  });
});

describe("验收 2：三种向上汇报契约", () => {
  it("验收2-ReportKindSchema 固定为 done / decide / stuck 三种", () => {
    for (const kind of ["done", "decide", "stuck"]) {
      expect(accepts("ReportKindSchema", kind), kind).toBe(true);
    }
    expect(accepts("ReportKindSchema", "blocked")).toBe(false);
  });
});

const SPAWNING_OVERRIDES: readonly [string, Readonly<Record<string, unknown>>][] = [
  ["liaison", {}],
  ["dispatcher", {}],
];

describe("验收 3：对接与调度只在主控机，负责人可放开到开发设备（#1854）", () => {
  it("验收3-对接或调度把 machine 改成非 m1 时角色表拒绝，负责人和其他角色可以改", () => {
    const shape = roleTableShape();
    const withCustom = [...DEFAULT_ROLES, role("security_reviewer", 2)];
    for (const [id, extra] of SPAWNING_OVERRIDES) {
      const rows = withCustom.map((entry) => (entry.id === id ? { ...entry, ...extra, machine: "build-box" } : entry));
      expect(accepts("RoleTableSchema", shape(rows)), id).toBe(false);
    }
    expect(accepts("RoleTableSchema", shape(withRole("liaison", { machine: "m1" })))).toBe(true);
    expect(accepts("RoleTableSchema", shape(withRole("lead", { machine: "build-box" })))).toBe(true);
    expect(accepts("RoleTableSchema", shape(withRole("worker", { machine: "build-box" })))).toBe(true);
  });

  it("验收3-resolveRoleTargetMachine 对对接和调度一律返回 m1，负责人和工人继承 AI 程序的远端默认设备", () => {
    const remoteProgram = agyProgram({ defaultMachine: "build-box" });
    for (const [id, extra] of SPAWNING_OVERRIDES) {
      const entry = { ...(DEFAULT_ROLES.find((row) => row.id === id) ?? role(id, 2)), ...extra };
      expect(callExport("resolveRoleTargetMachine", [entry, remoteProgram]), id).toBe("m1");
    }
    const lead = DEFAULT_ROLES.find((row) => row.id === "lead");
    expect(callExport("resolveRoleTargetMachine", [lead, remoteProgram])).toBe("build-box");
    const worker = DEFAULT_ROLES.find((row) => row.id === "worker");
    expect(callExport("resolveRoleTargetMachine", [worker, remoteProgram])).toBe("build-box");
  });

  it("验收3-角色表拒绝模糊模型别名与纯数字账号编号", () => {
    const shape = roleTableShape();
    for (const model of ["", "latest", "auto", "default"]) {
      expect(accepts("RoleTableSchema", shape(withRole("worker", { model }))), model).toBe(false);
    }
    expect(accepts("RoleTableSchema", shape(withRole("worker", { accountAlias: "team-a" })))).toBe(true);
    for (const accountAlias of ["3", "12"]) {
      expect(accepts("RoleTableSchema", shape(withRole("worker", { accountAlias }))), accountAlias).toBe(false);
    }
  });
});

const VENDOR_RULE_SHAPES: readonly unknown[] = [
  { claude: "anthropic", gemini: "google", gpt: "openai", o: "openai" },
  [
    { prefix: "claude", vendor: "anthropic" },
    { prefix: "gemini", vendor: "google" },
    { prefix: "gpt", vendor: "openai" },
  ],
  [
    { match: "claude", vendor: "anthropic" },
    { match: "gemini", vendor: "google" },
    { match: "gpt", vendor: "openai" },
  ],
  [
    { pattern: "^claude", vendor: "anthropic" },
    { pattern: "^gemini", vendor: "google" },
    { pattern: "^gpt", vendor: "openai" },
  ],
];

function programInput(id: string, adapter: string, rules: unknown, extra: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { id, mode: "cli", defaultMachine: "m1", adapter, modelVendorRules: rules, statusReporting: "osc7501", ...extra };
}

function parsedProgram(id: string, adapter: string, extra: Readonly<Record<string, unknown>> = {}): unknown {
  for (const rules of VENDOR_RULE_SHAPES) {
    const parsed = safeParse("AiProgramEntrySchema", programInput(id, adapter, rules, extra));
    if (parsed.success) return parsed.data;
  }
  throw new Error(`AiProgramEntrySchema 不接受任何常见写法的 ${id} 程序`);
}

function agyProgram(extra: Readonly<Record<string, unknown>> = {}): unknown {
  return parsedProgram("agy", "builtin:agy", extra);
}

describe("验收 4：不同家按模型厂商判定", () => {
  it("验收4-同在 agy 里的 Gemini 与 Claude 判为不同厂商，分别在 claude_code 与 agy 里的 Claude 判为同一厂商", () => {
    const agy = agyProgram();
    const claudeCode = parsedProgram("claude_code", "builtin:claude_code");
    const geminiInAgy = callExport("resolveModelVendor", ["gemini-4-neon-high", agy]);
    const claudeInAgy = callExport("resolveModelVendor", ["claude-opus-5-5", agy]);
    const claudeInClaudeCode = callExport("resolveModelVendor", ["claude-opus-5-5", claudeCode]);
    for (const vendor of [geminiInAgy, claudeInAgy, claudeInClaudeCode]) {
      expect(vendor).not.toBeNull();
      expect(vendor).not.toBeUndefined();
    }
    expect(claudeInAgy).not.toEqual(geminiInAgy);
    expect(claudeInClaudeCode).toEqual(claudeInAgy);
  });
});

interface MergeOutcome {
  readonly method: unknown;
  readonly failed: boolean;
}

function readMergeResult(result: unknown): MergeOutcome {
  if (typeof result === "string") return { method: result, failed: false };
  if (result instanceof Error) return { method: null, failed: true };
  if (typeof result !== "object" || result === null) return { method: result, failed: false };
  const method: unknown = Reflect.get(result, "method") ?? Reflect.get(result, "mergeMethod") ?? Reflect.get(result, "value");
  const failed = Reflect.get(result, "ok") === false || Reflect.get(result, "error") !== undefined;
  return { method, failed };
}

function inferMerge(args: readonly unknown[]): MergeOutcome {
  try {
    return readMergeResult(callExport("inferProjectMergeMethod", args));
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("没有导出")) throw error;
    return { method: null, failed: error !== undefined };
  }
}

describe("验收 4：仓库合入方式推断", () => {
  const squashOnly = { allowRebaseMerge: false, allowSquashMerge: true, allowMergeCommit: false };
  const allAllowed = { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true };

  it("验收4-只允许 squash 的仓库返回 squash", () => {
    expect(inferMerge([squashOnly])).toEqual({ method: "squash", failed: false });
  });

  it("验收4-三种都允许时 rebase 优先", () => {
    expect(inferMerge([allAllowed])).toEqual({ method: "rebase", failed: false });
  });

  it("验收4-本机覆写指定仓库禁止的方式时返回错误", () => {
    expect(inferMerge([squashOnly, "merge"]).failed).toBe(true);
  });
});

it("fallback 未覆盖被检查字段时 roleCandidateIssuePath 返回 null", () => {
  const fallback = { id: "alt", order: 1, effort: "high" as const };
  const roleEntry = {
    id: "worker",
    layer: 2 as const,
    displayName: "Worker",
    summary: "Worker",
    invocation: "cli" as const,
    aiProgram: "agy",
    model: "gemini-helium-high",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "worker" as const,
    fallbacks: [fallback],
  };
  expect(contract.roleCandidateIssuePath(roleEntry, { fallback, role: roleEntry }, ["machine"])).toBeNull();
});

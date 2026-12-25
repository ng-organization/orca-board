import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contract from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import * as hostRuntime from "../index.ts";

// #785 验收测试（编排三张表 · 默认表与三层加载）。测试即约定，小单没写死的地方这样定：
// - 默认表 TOML 放在 packages/host-runtime/src/config/ 下（文件名不限，找含 liaison 的 .toml）。
// - loadOrchestrationConfig(options?) 可同步可异步；本机覆写同时给 localOverrideToml（文本）
//   与 localOverridePath（同内容的文件），实现认其中一个即可；环境变量从 options.env 读。
// - 成功结果里能找到三张表（roles / aiPrograms / workflow，数组或按标识的记录都行）和一个
//   SHA-256 版本串；失败可以返回 { ok: false, ... } 或抛错，报错里要带 TOML 行号。
// - 本机覆写只写跟默认不同的地方：表的写法跟默认 TOML 一致（[roles.<id>] 或 [[roles]] + id），
//   按标识合并，字段用 snake_case；删角色写 remove = true。

type Json = Record<string, unknown>;
type Outcome =
  | { readonly ok: true; readonly config: Json; readonly version: string }
  | { readonly ok: false; readonly text: string };
interface Layout {
  readonly kind: "array" | "keyed";
  readonly path: string;
}

const SHA256 = /^(?:sha256:)?[0-9a-f]{64}$/u;
const HEADER = /^\[\[?[\w.\- "]+\]\]?$/u;
const DEFAULT_ROLE_LAYERS: Readonly<Record<string, number>> = {
  liaison: 1,
  dispatcher: 1,
  verifier: 1,
  researcher: 1,
  side_reviewer: 1,
  prototyper: 1,
  lead: 2,
  worker: 2,
  worker_complex: 2,
  reviewer: 2,
};

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const snake = (name: string): string => name.replace(/[A-Z]/gu, (ch) => `_${ch.toLowerCase()}`);

function errorText(value: unknown): string {
  return JSON.stringify(value, (key, inner: unknown) => {
    if (key === "stack") return undefined;
    return inner instanceof Error ? { message: inner.message, ...Object.fromEntries(Object.entries(inner)) } : inner;
  });
}

function normalize(raw: unknown): Outcome {
  if (!isRecord(raw) || raw["ok"] === false) return { ok: false, text: errorText(raw) };
  const inner = raw["config"] ?? raw["tables"];
  const config = isRecord(inner) ? inner : raw;
  const version = [...Object.values(raw), ...Object.values(config)].find(
    (value): value is string => typeof value === "string" && SHA256.test(value),
  );
  if (version === undefined) return { ok: false, text: `加载成功但没有 SHA-256 表版本：${errorText(raw)}` };
  return { ok: true, config, version };
}

async function load(options?: Json): Promise<Outcome> {
  const fn: unknown = Reflect.get(hostRuntime, "loadOrchestrationConfig");
  if (typeof fn !== "function") throw new Error("@orca-board/host-runtime 没有导出 loadOrchestrationConfig");
  let raw: unknown;
  try {
    raw = await Reflect.apply(fn, undefined, options === undefined ? [] : [options]);
  } catch (error: unknown) {
    return { ok: false, text: errorText(error) };
  }
  return normalize(raw);
}

async function loadOk(options?: Json): Promise<{ readonly config: Json; readonly version: string }> {
  const outcome = await load(options);
  if (!outcome.ok) throw new Error(`loadOrchestrationConfig 加载失败：${outcome.text}`);
  return outcome;
}

async function loadFail(options: Json): Promise<string> {
  const outcome = await load(options);
  if (outcome.ok) throw new Error("预期校验失败，实际加载成功");
  return outcome.text;
}

function entries(value: unknown, key: string): readonly Json[] {
  const nested = isRecord(value) ? (value["nodes"] ?? value["entries"] ?? value[key]) : undefined;
  const target = Array.isArray(nested) || isRecord(nested) ? nested : value;
  if (Array.isArray(target)) return target.filter(isRecord);
  if (!isRecord(target)) return [];
  return Object.entries(target).flatMap(([id, entry]) => (isRecord(entry) ? [{ id, ...entry }] : []));
}

function table(config: Json, keys: readonly string[]): readonly Json[] {
  const key = keys.find((name) => config[name] !== undefined);
  return key === undefined ? [] : entries(config[key], key);
}

const roles = (config: Json): readonly Json[] => table(config, ["roles", "roleTable"]);
const programs = (config: Json): readonly Json[] =>
  table(config, ["aiPrograms", "ai_programs", "programs", "aiProgramTable"]);
const nodes = (config: Json): readonly Json[] => table(config, ["workflow", "workflowTable", "nodes", "workflowNodes"]);
const byId = (list: readonly Json[], id: string): Json | undefined => list.find((entry) => entry["id"] === id);
const ids = (list: readonly Json[]): readonly string[] =>
  list.map((entry) => entry["id"]).filter((id): id is string => typeof id === "string");
const field = (entry: Json | undefined, name: string): unknown => entry?.[name] ?? entry?.[snake(name)];

async function defaultsText(): Promise<string> {
  const dir = import.meta.dirname;
  const names = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith(".toml"));
  const texts = await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
  const hits = texts.filter((text) => /\bliaison\b/u.test(text));
  if (hits.length === 0) throw new Error("packages/host-runtime/src/config/ 下没有含 liaison 的默认表 TOML");
  return hits.join("\n");
}

function detectLayout(text: string, marker: string): Layout {
  const assignment = new RegExp(`^${marker}\\s*=`, "u");
  let current: string | null = null;
  let header: string | null = null;
  for (const line of text.split(/\r?\n/u).map((raw) => raw.trim())) {
    if (HEADER.test(line)) current = line;
    else if (current !== null && assignment.test(line)) {
      header = current;
      break;
    }
  }
  if (header === null) throw new Error(`默认表 TOML 里找不到带 ${marker} 字段的表`);
  if (header.startsWith("[[")) return { kind: "array", path: header.slice(2, -2).trim() };
  const path = header.slice(1, -1).trim();
  return { kind: "keyed", path: path.slice(0, path.lastIndexOf(".")) };
}

function entryToml(layout: Layout, id: string, lines: readonly string[]): string {
  const head = layout.kind === "keyed" ? [`[${layout.path}.${id}]`] : [`[[${layout.path}]]`, `id = "${id}"`];
  return [...head, ...lines].join("\n");
}

function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (!isRecord(value)) throw new Error(`无法写成 TOML：${errorText(value)}`);
  const pairs = Object.entries(value).map(([key, inner]) => `${JSON.stringify(snake(key))} = ${tomlValue(inner)}`);
  return `{ ${pairs.join(", ")} }`;
}

async function overrideOptions(text: string, env: Readonly<Record<string, string>> = {}): Promise<Json> {
  const dir = await mkdtemp(join(process.env["HOME"] ?? tmpdir(), "orca-785-"));
  const localOverridePath = join(dir, "orchestration.toml");
  await writeFile(localOverridePath, text, "utf8");
  return { localOverrideToml: text, localOverridePath, env };
}

async function roleOverride(id: string, lines: readonly string[]): Promise<string> {
  return entryToml(detectLayout(await defaultsText(), "tool_policy"), id, lines);
}

function reportedLines(text: string): readonly number[] {
  const patterns = [/"line"\s*:\s*(\d+)/gu, /\bline\s*[:#]?\s*(\d+)/giu, /第\s*(\d+)\s*行/gu, /行号?\s*[:：]?\s*(\d+)/gu, /\.toml:(\d+)/gu];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => Number(match[1])));
}

function hasReportKinds(value: unknown, depth = 0): boolean {
  const kinds = (list: readonly unknown[]): boolean => {
    const names = list.map((item) => (isRecord(item) ? (item["kind"] ?? item["id"]) : item));
    return names.length === 3 && ["done", "decide", "stuck"].every((kind) => names.includes(kind));
  };
  if (depth > 6) return false;
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value;
    return kinds(list) || list.some((item) => hasReportKinds(item, depth + 1));
  }
  return isRecord(value) && (kinds(Object.keys(value)) || Object.values(value).some((item) => hasReportKinds(item, depth + 1)));
}

describe("验收 2：默认三张表零配置可用", () => {
  it("验收2-零配置 loadOrchestrationConfig() 加载两层 6 角色及默认关系", async () => {
    const list = roles((await loadOk()).config);
    expect(new Set(ids(list))).toEqual(new Set(Object.keys(DEFAULT_ROLE_LAYERS)));
    for (const [id, layer] of Object.entries(DEFAULT_ROLE_LAYERS)) {
      expect(field(byId(list, id), "layer"), id).toBe(layer);
    }
    expect(field(byId(list, "dispatcher"), "canSpawnChildren")).toBe(true);
    expect(field(byId(list, "lead"), "canSpawnChildren")).toBe(true);
    expect(field(byId(list, "worker"), "escalateQuestionsToParent")).toBe(true);
    expect(field(byId(list, "reviewer"), "mustDifferVendorFrom")).toContain("worker");
    expect(field(byId(list, "verifier"), "mustDifferVendorFrom")).toContain("worker");
  });

  it("验收2-零配置含 4 个内置 AI 程序（默认设备都是 m1）、10 个流程节点与三种汇报契约", async () => {
    const { config } = await loadOk();
    const list = programs(config);
    expect(new Set(ids(list))).toEqual(new Set(["claude_code", "agy", "codex", "gemini_app"]));
    expect(list.map((entry) => field(entry, "defaultMachine"))).toEqual(["m1", "m1", "m1", "m1"]);
    const flow = nodes(config);
    expect(flow).toHaveLength(10);
    const roleIds = new Set(ids(roles(config)));
    const owners = flow.map((node) => field(node, "ownerRole"));
    expect(owners.filter((owner) => typeof owner !== "string" || !roleIds.has(owner))).toEqual([]);
    expect(hasReportKinds(config)).toBe(true);
  });

  it("验收2-零配置产出稳定的 SHA-256 表版本，表内容变了版本跟着变", async () => {
    const first = await loadOk();
    const second = await loadOk();
    expect(first.version).toMatch(SHA256);
    expect(second.version).toBe(first.version);
    const changed = await loadOk(await overrideOptions(await roleOverride("worker", ['summary = "Changed for the version test."'])));
    expect(changed.version).not.toBe(first.version);
  });

  it("验收2-默认表 TOML 不含本机路径、邮箱、纯数字账号编号或真实设备名", async () => {
    const text = await defaultsText();
    expect(text).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\/|[A-Za-z]:\\/u);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/u);
    expect(text).not.toMatch(/^\s*account(?:_ref|_id|_index|_number)?\s*=\s*"?\d+"?\s*$/mu);
    const machines = [...text.matchAll(/^\s*(?:default_)?machine\s*=\s*"([^"]*)"/gmu)].map((match) => match[1]);
    expect(machines.length).toBeGreaterThan(0);
    expect(machines.filter((machine) => machine !== "m1")).toEqual([]);
    expect(text).not.toMatch(/\b[\w-]+\.(?:local|lan|ts\.net)\b|macbook|mac-?mini|imac/iu);
  });
});

const SECURITY_REVIEWER = [
  "layer = 2",
  'display_name = "Security reviewer"',
  'summary = "Reviews changes for security issues."',
  'invocation = "cli"',
  'ai_program = "my_tool"',
  'model = "acme-coder-1"',
  "can_spawn_children = false",
  "must_differ_vendor_from = []",
  "escalate_questions_to_parent = false",
  'tool_policy = "read_only"',
];
const MY_TOOL = ['mode = "cli"', 'default_machine = "m1"', 'adapter = "custom"', 'command = ["my-tool", "--model", "{model}"]'];

function reassignNodes(layout: Layout, list: readonly Json[], from: string, to: string): readonly string[] {
  return list.flatMap((node) => {
    const lines = Object.entries(node).flatMap(([key, value]): string[] => {
      const items: readonly unknown[] | null = Array.isArray(value) ? value : null;
      if (key === "id" || (value !== from && items?.includes(from) !== true)) return [];
      const next = items === null ? to : items.map((item) => (item === from ? to : item));
      return [`${snake(key)} = ${tomlValue(next)}`];
    });
    const id = node["id"];
    return lines.length > 0 && typeof id === "string" ? [entryToml(layout, id, lines)] : [];
  });
}

async function addRemoveOverride(): Promise<string> {
  const text = await defaultsText();
  const base = (await loadOk()).config;
  const [roleLayout, programLayout] = [detectLayout(text, "tool_policy"), detectLayout(text, "adapter")];
  const rules = field(byId(programs(base), "codex"), "modelVendorRules");
  const sections = [
    "# local orchestration override",
    entryToml(roleLayout, "reviewer", ["remove = true"]),
    entryToml(roleLayout, "security_reviewer", SECURITY_REVIEWER),
    entryToml(programLayout, "agy", ['default_machine = "build-box"']),
    entryToml(programLayout, "my_tool", [...MY_TOOL, ...(rules === undefined ? [] : [`model_vendor_rules = ${tomlValue(rules)}`])]),
    ...reassignNodes(detectLayout(text, "owner_role"), nodes(base), "reviewer", "security_reviewer"),
  ];
  return `${sections.join("\n\n")}\n`;
}

describe("验收 3：三层合并", () => {
  it("验收3-本机覆盖文件可增删角色、改 AI 程序默认设备、添加 custom AI 程序（状态记 unknown）", async () => {
    const { config } = await loadOk(await overrideOptions(await addRemoveOverride()));
    const roleIds = ids(roles(config));
    expect(roleIds).toContain("liaison");
    expect(roleIds).toContain("security_reviewer");
    expect(roleIds).not.toContain("reviewer");
    const list = programs(config);
    expect(field(byId(list, "agy"), "defaultMachine")).toBe("build-box");
    expect(field(byId(list, "claude_code"), "defaultMachine")).toBe("m1");
    expect(field(byId(list, "my_tool"), "adapter")).toBe("custom");
    expect(field(byId(list, "my_tool"), "statusReporting")).toBe("unknown");
  });

  it("验收3-环境变量单值覆写优先级高于本机文件", async () => {
    const fileLines = ['ai_program = "agy"', 'model = "gemini-4-neon-high"', 'machine = "build-box"', 'account_alias = "team-file"'];
    const override = await roleOverride("worker", fileLines);
    const pick = (config: Json): readonly unknown[] =>
      ["aiProgram", "model", "machine", "accountAlias"].map((name) => field(byId(roles(config), "worker"), name));
    expect(pick((await loadOk(await overrideOptions(override))).config)).toEqual(["agy", "gemini-4-neon-high", "build-box", "team-file"]);
    const env = {
      ORCA_ROLE_WORKER_AI_PROGRAM: "claude_code",
      ORCA_ROLE_WORKER_MODEL: "claude-sonnet-5-5",
      ORCA_ROLE_WORKER_MACHINE: "gpu-box",
      ORCA_ROLE_WORKER_ACCOUNT: "team-env",
    };
    expect(pick((await loadOk(await overrideOptions(override, env))).config)).toEqual(["claude_code", "claude-sonnet-5-5", "gpu-box", "team-env"]);
  });
});

describe("验收 3：硬校验", () => {
  it("验收3-对接或调度把 machine 改成非 m1 时校验拒绝并说明原因，负责人允许改到开发设备", async () => {
    for (const id of ["liaison", "dispatcher"]) {
      const failure = await loadFail(await overrideOptions(await roleOverride(id, ['machine = "build-box"'])));
      expect(failure, id).toMatch(/machine/iu);
    }
    const leadOk = await loadOk(await overrideOptions(await roleOverride("lead", ['machine = "build-box"'])));
    expect(field(byId(roles(leadOk.config), "lead"), "machine")).toBe("build-box");
    const envFailure = await loadFail(await overrideOptions("", { ORCA_ROLE_LIAISON_MACHINE: "build-box" }));
    expect(envFailure).toMatch(/machine/iu);
  });

  it("验收3-resolveRoleTargetMachine 对默认表里的对接、调度一律返回 m1，负责人继承远端默认设备", async () => {
    const programLayout = detectLayout(await defaultsText(), "adapter");
    const override = entryToml(programLayout, "agy", ['default_machine = "build-box"']);
    const { config } = await loadOk(await overrideOptions(override));
    const agy = byId(programs(config), "agy");
    expect(field(agy, "defaultMachine")).toBe("build-box");
    const resolve: unknown = Reflect.get(contract, "resolveRoleTargetMachine");
    if (typeof resolve !== "function") throw new Error("@orca-board/contract 没有导出 resolveRoleTargetMachine");
    for (const id of ["liaison", "dispatcher"]) {
      const machine: unknown = Reflect.apply(resolve, undefined, [byId(roles(config), id), agy]);
      expect(machine, id).toBe("m1");
    }
    const leadMachine: unknown = Reflect.apply(resolve, undefined, [byId(roles(config), "lead"), agy]);
    expect(leadMachine, "lead").toBe("build-box");
  });

  it.each([
    { label: "引用不存在的 aiProgram", line: 'ai_program = "ghost_program"' },
    { label: "模糊模型别名 latest", line: 'model = "latest"' },
    { label: "模糊模型别名 auto", line: 'model = "auto"' },
    { label: "accountAlias 写纯数字编号", line: 'account_alias = "3"' },
    { label: "TOML 字段类型错误", line: 'layer = "two"' },
  ])("验收3-$label 时校验失败并报出精确 TOML 行号", async ({ line }) => {
    const body = await roleOverride("worker", ['summary = "Writes code."', line]);
    const text = `# local orchestration override\n\n${body}\n`;
    const expectedLine = text.split("\n").indexOf(line) + 1;
    const failure = await loadFail(await overrideOptions(text));
    expect(reportedLines(failure)).toContain(expectedLine);
  });
});

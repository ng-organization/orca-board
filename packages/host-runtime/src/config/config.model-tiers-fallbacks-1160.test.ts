// #1160 验收测试（第 1 份：[model_tiers] 三档、min_model_tier 只升不降、键表备选 [roles.<id>.fallbacks.<fid>]）。
// 测试即约定，工单与 ADR 0032 §4.1–§4.2 没写死的地方这样定：
// - 一律经 loadOrchestrationConfig({ localOverrideToml, localOverridePath }) 读本机覆盖；要「默认层」自带备选时，
//   传 defaultsToml = 仓库真实默认表全文 + 末尾追加的探针角色（defaultsSource 照旧叫 "orchestration-tables.toml"）。
// - 报错沿用 OrchestrationConfigError.issues，只要求能找到一条 source 与 line 都对上的；可接受的行在每条用例里列明：
//   · [model_tiers] 缺键报在该表的表头行，issue 的 path 或 message 里点名缺的档（如 medium）；空数组、空模式报在该档那一行；
//     同一精确前缀跨档重名报在本机覆盖引入它的那一行（或默认表里另一档那一行）。
//   · min_model_tier 违规报在「违规候选」那里：主配置报角色表头或它的 model 行；备选报该备选表头或它的 model 行
//     （不是 min_model_tier 那一行）；min_model_tier 取值不在三档内报在它自己那一行，message 列出合法档名。
//   · 备选 order 重复报在任一重复的 order 行；非正整数报在那条 order 行；超过 16 条报在该角色范围内任一行，message 带 16；
//     禁止覆盖字段报在该字段那一行；非法 when.peer_vendor_is 报在 when 那一行。
// - 加载结果：config.modelTiers = { strong, medium, light }（字符串数组）；角色条目带 minModelTier 与 fallbacks。
//   fallbacks 按生效顺序（order 升序）给出：数组（每项带 id 或 fid）或以 <fid> 为键、插入顺序即生效顺序的记录都行；
//   每项字段 camelCase 或 snake_case 都认；没覆盖的字段（如 ai_program）沿用角色主配置。
// - resolveModelTier(model, modelTiers) 从 @orca-board/contract 导出，
//   modelTiers 就是 config.modelTiers 的形状，返回 "light" | "medium" | "strong" | null。
import { readFileSync } from "node:fs";
import * as contract from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as hostRuntime from "../index.ts";

const OVERRIDE = "/virtual/orca-1160/orchestration.toml";
const DEFAULTS = "orchestration-tables.toml";
const BASELINE_TIERS = {
  strong: ["claude-opus-", "gemini-4-carbon-", "gemini-carbon-", "gemini-app-carbon"],
  medium: ["claude-sonnet-", "gemini-4-neon-", "gemini-neon-", "gemini-app-neon"],
  light: ["claude-haiku-", "gemini-4-helium-", "gemini-helium-"],
} as const;
const TiersSchema = z.object({ strong: z.array(z.string()), medium: z.array(z.string()), light: z.array(z.string()) });
const LooseRecordSchema = z.record(z.string(), z.unknown());
const PROBE_FIELDS: Readonly<Record<string, string>> = {
  layer: "2", display_name: '"Probe"', summary: '"Acceptance probe role for #1160."',
  invocation: '"cli"', ai_program: '"agy"', model: '"gemini-4-neon-high"', tool_policy: '"read_only"',
};

type Fields = Readonly<Record<string, string>>;
type Issue = hostRuntime.OrchestrationConfigIssue;
interface Step { readonly fid: string | null; readonly aiProgram: string; readonly model: string; readonly peer: unknown }

const realDefaults = (): string => readFileSync(hostRuntime.ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
const pairs = (fields: Fields): string[] => Object.entries(fields).map(([key, value]) => `${key} = ${value}`);
const roleBlock = (id: string, fields: Fields = {}): string[] => [`[roles.${id}]`, ...pairs({ ...PROBE_FIELDS, ...fields })];
const fbBlock = (roleId: string, fid: string, fields: Fields): string[] => [`[roles.${roleId}.fallbacks.${fid}]`, ...pairs(fields)];
const toml = (...blocks: readonly (readonly string[])[]): string =>
  ["# #1160 probe", "", ...blocks.flatMap((block) => [...block, ""])].join("\n");

function lineOf(text: string, header: string, key?: string): number {
  const lines = text.split("\n");
  const start = lines.indexOf(header);
  if (start < 0) throw new Error(`测试数据里找不到 ${header}`);
  if (key === undefined) return start + 1;
  for (let i = start + 1; i < lines.length && !(lines[i] ?? "").startsWith("["); i += 1) {
    if ((lines[i] ?? "").startsWith(`${key} =`)) return i + 1;
  }
  throw new Error(`测试数据里 ${header} 下找不到 ${key}`);
}

async function load(override: string, extraDefaults?: string): Promise<hostRuntime.LoadedOrchestrationConfig> {
  const defaults = extraDefaults === undefined ? {} : { defaultsToml: `${realDefaults()}\n${extraDefaults}`, defaultsSource: DEFAULTS };
  return hostRuntime.loadOrchestrationConfig({ localOverrideToml: override, localOverridePath: OVERRIDE, ...defaults });
}

async function loadIssues(override: string, options: { readonly defaultsToml?: string } = {}): Promise<readonly Issue[]> {
  try {
    await hostRuntime.loadOrchestrationConfig({ localOverrideToml: override, localOverridePath: OVERRIDE, ...options, defaultsSource: DEFAULTS });
  } catch (error: unknown) {
    if (error instanceof hostRuntime.OrchestrationConfigError) return error.issues;
    throw error;
  }
  throw new Error("预期抛出 OrchestrationConfigError，实际加载成功");
}

function issueAt(issues: readonly Issue[], source: string, lines: readonly number[], mention?: RegExp): { readonly hit: boolean; readonly want: string; readonly issues: readonly Issue[] } {
  const hit = issues.some((issue) => issue.source === source && issue.line !== null && lines.includes(issue.line)
    && (mention === undefined || mention.test(`${issue.path} ${issue.message}`)));
  return { hit, want: `${source}:${lines.join("|")}${mention === undefined ? "" : ` 提到 ${String(mention)}`}`, issues };
}

function readString(record: Readonly<Record<string, unknown>>, camel: string, snake: string): string | undefined {
  const value = record[camel] ?? record[snake];
  return typeof value === "string" ? value : undefined;
}

function chainOf(config: hostRuntime.LoadedOrchestrationConfig, roleId: string): readonly Step[] {
  const role = config.roles.find((entry) => entry.id === roleId);
  if (role === undefined) throw new Error(`加载结果里没有角色 ${roleId}`);
  const raw: unknown = Reflect.get(role, "fallbacks") ?? [];
  const entries = Array.isArray(raw)
    ? raw.map((item, i) => { const rec = LooseRecordSchema.parse(item); return [readString(rec, "id", "fid") ?? String(i), rec] as const; })
    : Object.entries(LooseRecordSchema.parse(raw)).map(([fid, item]) => [fid, LooseRecordSchema.parse(item)] as const);
  return [{ fid: null, aiProgram: role.aiProgram, model: role.model, peer: null }, ...entries.map(([fid, rec]) => {
    const when = LooseRecordSchema.safeParse(rec["when"]);
    return {
      fid, aiProgram: readString(rec, "aiProgram", "ai_program") ?? role.aiProgram, model: readString(rec, "model", "model") ?? role.model,
      peer: when.success ? (when.data["peerVendorIs"] ?? when.data["peer_vendor_is"] ?? null) : null,
    };
  })];
}

const fids = (steps: readonly Step[]): readonly (string | null)[] => steps.map((step) => step.fid);

function stripSection(text: string, header: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(header);
  if (start < 0) return text;
  let end = start + 1;
  while (end < lines.length && !(lines[end] ?? "").startsWith("[")) end += 1;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

describe("#1160 [model_tiers] 三档：基线、最长前缀、缺键/空模式/跨档重名", () => {
  it("默认表加载出 ADR 0032 §4.1 的基线三档", async () => {
    const tiers = TiersSchema.parse(Reflect.get(await load(""), "modelTiers"));
    expect([...tiers.strong].sort()).toEqual([...BASELINE_TIERS.strong].sort());
    expect([...tiers.medium].sort()).toEqual([...BASELINE_TIERS.medium].sort());
    expect([...tiers.light].sort()).toEqual([...BASELINE_TIERS.light].sort());
  });

  it("resolveModelTier 按最长前缀归档，认不出返回 null", async () => {
    const fn: unknown = Reflect.get(contract, "resolveModelTier");
    if (typeof fn !== "function") throw new Error("@orca-board/contract 没有导出 resolveModelTier");
    const tierOf = (model: string, tiers: unknown): unknown => Reflect.apply(fn, undefined, [model, tiers]);
    const tiers: unknown = Reflect.get(await load(""), "modelTiers");
    expect(["claude-opus-5-5", "claude-sonnet-5-5-high", "gemini-helium-high", "gemini-app-carbon", "gemini-4-neon-high", "gpt-5-codex"]
      .map((model) => tierOf(model, tiers))).toEqual(["strong", "medium", "light", "strong", "medium", null]);
    const nested = { strong: ["gemini-app-carbon"], medium: ["gemini-app-"], light: ["gemini-"] };
    expect(["gemini-app-carbon", "gemini-app-neon", "gemini-helium-high"].map((model) => tierOf(model, nested)))
      .toEqual(["strong", "medium", "light"]);
  });

  it("加载期判档走最长前缀：light 加了宽前缀 claude- 后 Opus 仍算 strong，其他 claude-* 落到 light", async () => {
    const tiers = ["[model_tiers]", 'light = ["claude-haiku-", "gemini-4-helium-", "gemini-helium-", "claude-"]'];
    const strongRole = (model: string): string[] =>
      roleBlock("tier_probe", { min_model_tier: '"strong"', ai_program: '"claude_code"', model });
    expect(chainOf(await load(toml(tiers, strongRole('"claude-opus-5-5"'))), "tier_probe")[0]?.model).toBe("claude-opus-5-5");
    const text = toml(tiers, strongRole('"claude-wide-5"'));
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, "[roles.tier_probe]"), lineOf(text, "[roles.tier_probe]", "model")])).toMatchObject({ hit: true });
  });

  it("默认表 [model_tiers] 缺 medium 键：报在默认表该表表头，并点名 medium", async () => {
    const defaultsToml = `${stripSection(realDefaults(), "[model_tiers]")}\n[model_tiers]\n${pairs({
      strong: JSON.stringify(BASELINE_TIERS.strong), light: JSON.stringify(BASELINE_TIERS.light),
    }).join("\n")}\n`;
    expect(issueAt(await loadIssues("", { defaultsToml }), DEFAULTS, [lineOf(defaultsToml, "[model_tiers]")], /medium/u)).toMatchObject({ hit: true });
  });

  it.each([
    { label: "空数组", tierLine: "light = []" },
    { label: "空模式", tierLine: 'light = ["claude-haiku-", ""]' },
    { label: "跨档重名（默认表 medium 已有 claude-sonnet-）", tierLine: 'light = ["claude-haiku-", "gemini-helium-", "claude-sonnet-"]' },
  ])("本机覆盖 [model_tiers] $label：报在该档那一行", async ({ tierLine }) => {
    const text = toml(["[model_tiers]", tierLine]);
    const defaultsMedium = hostRuntime.findTomlPathLine(realDefaults(), ["model_tiers", "medium"]);
    const issues = await loadIssues(text);
    const hit = issues.some((issue) => (issue.source === OVERRIDE && issue.line === lineOf(text, "[model_tiers]", "light"))
      || (issue.source === DEFAULTS && defaultsMedium !== null && issue.line === defaultsMedium && tierLine.includes("claude-sonnet-")));
    expect(hit, JSON.stringify(issues)).toBe(true);
  });
});

describe("#1160 min_model_tier 只升不降：主配置与备选都要 >= 最低档", () => {
  it("取值不在三档内报在 min_model_tier 那一行", async () => {
    const text = toml(roleBlock("tier_probe", { min_model_tier: '"ultra"' }));
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, "[roles.tier_probe]", "min_model_tier")], /light|medium|strong/u)).toMatchObject({ hit: true });
  });

  it.each([
    { label: "主配置低于最低档", fields: { min_model_tier: '"medium"', model: '"gemini-helium-high"' } },
    { label: "主配置无法判档", fields: { min_model_tier: '"light"', ai_program: '"codex"', model: '"gpt-5-codex"' } },
  ])("$label：报在主配置", async ({ fields }) => {
    const text = toml(roleBlock("tier_probe", fields));
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, "[roles.tier_probe]"), lineOf(text, "[roles.tier_probe]", "model")])).toMatchObject({ hit: true });
  });

  it.each([
    { label: "备选低于最低档", fields: { order: "1", model: '"gemini-helium-high"' } },
    { label: "备选无法判档", fields: { order: "1", ai_program: '"codex"', model: '"gpt-5-codex"' } },
  ])("$label：报在该备选", async ({ fields }) => {
    const text = toml(roleBlock("tier_probe", { min_model_tier: '"medium"' }), fbBlock("tier_probe", "low", fields));
    const header = "[roles.tier_probe.fallbacks.low]";
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, header), lineOf(text, header, "model")])).toMatchObject({ hit: true });
  });

  it("往上换档（medium 角色配 Opus 备选）照常加载", async () => {
    const text = toml(roleBlock("tier_probe", { min_model_tier: '"medium"' }),
      fbBlock("tier_probe", "up", { order: "1", ai_program: '"claude_code"', model: '"claude-opus-5-5"' }));
    expect(chainOf(await load(text), "tier_probe").map((step) => step.model)).toEqual(["gemini-4-neon-high", "claude-opus-5-5"]);
  });

  it("继承自父角色的违规备选：报父角色里那条备选的原始行号，并写明 inherited from <父角色>", async () => {
    const text = toml(
      roleBlock("tier_base", { min_model_tier: '"light"', model: '"gemini-helium-high"' }),
      fbBlock("tier_base", "cheap", { order: "1", model: '"gemini-helium-high"' }),
      ["[roles.tier_child]", 'extends = "tier_base"', 'min_model_tier = "medium"', 'model = "gemini-4-neon-high"'],
    );
    const header = "[roles.tier_base.fallbacks.cheap]";
    const issues = await loadIssues(text);
    const hit = issues.some((issue) => issue.source === OVERRIDE && issue.line !== null
      && [lineOf(text, header), lineOf(text, header, "model")].includes(issue.line)
      && /inherited from\W{0,2}tier_base/u.test(`${issue.message} ${issue.hint}`));
    expect(hit, JSON.stringify(issues)).toBe(true);
  });
});

describe("#1160 键表备选：order 排序与校验", () => {
  it("按正整数 order 升序生效（与声明顺序、键名字母序、字符串序都不同）", async () => {
    const text = toml(roleBlock("fb_probe"),
      fbBlock("fb_probe", "a_two", { order: "2", ai_program: '"claude_code"', model: '"claude-sonnet-5-5"' }),
      fbBlock("fb_probe", "b_ten", { order: "10", ai_program: '"claude_code"', model: '"claude-opus-5-5"' }),
      fbBlock("fb_probe", "c_one", { order: "1", model: '"claude-sonnet-5-5-high"' }));
    const chain = chainOf(await load(text), "fb_probe");
    expect(fids(chain)).toEqual([null, "c_one", "a_two", "b_ten"]);
    expect(chain.map((step) => `${step.aiProgram}/${step.model}`)).toEqual([
      "agy/gemini-4-neon-high", "agy/claude-sonnet-5-5-high", "claude_code/claude-sonnet-5-5", "claude_code/claude-opus-5-5",
    ]);
  });

  it("order 重复：报在重复的 order 行", async () => {
    const text = toml(roleBlock("fb_probe"), fbBlock("fb_probe", "first", { order: "1" }),
      fbBlock("fb_probe", "dup_a", { order: "2" }), fbBlock("fb_probe", "dup_b", { order: "2" }));
    expect(issueAt(await loadIssues(text), OVERRIDE, [
      lineOf(text, "[roles.fb_probe.fallbacks.dup_a]", "order"), lineOf(text, "[roles.fb_probe.fallbacks.dup_b]", "order"),
    ])).toMatchObject({ hit: true });
  });

  it.each(["0", "-1", "1.5"])("order = %s 不是正整数：报在那条 order 行", async (order) => {
    const text = toml(roleBlock("fb_probe"), fbBlock("fb_probe", "first", { order: "1" }), fbBlock("fb_probe", "bad", { order }));
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, "[roles.fb_probe.fallbacks.bad]", "order")])).toMatchObject({ hit: true });
  });

  it("最多 16 条：16 条能加载，17 条报在该角色范围内并提到 16", async () => {
    const many = (count: number): string[][] => [...Array(count).keys()].map((i) =>
      fbBlock("fb_probe", `f${String(i + 1).padStart(2, "0")}`, { order: String(i + 1) }));
    expect(chainOf(await load(toml(roleBlock("fb_probe"), ...many(16))), "fb_probe")).toHaveLength(17);
    const text = toml(roleBlock("fb_probe"), ...many(17));
    const first = lineOf(text, "[roles.fb_probe]");
    const roleLines = [...Array(text.split("\n").length - first + 1).keys()].map((i) => first + i);
    expect(issueAt(await loadIssues(text), OVERRIDE, roleLines, /16/u)).toMatchObject({ hit: true });
  });
});

describe("#1160 键表备选：覆盖字段白名单与 when.peer_vendor_is", () => {
  it("白名单 8 个字段都能覆盖", async () => {
    const text = toml(roleBlock("fb_probe"), fbBlock("fb_probe", "all", {
      order: "1", invocation: '"cli"', ai_program: '"claude_code"', model: '"claude-opus-5-5"', effort: '"high"',
      account_alias: '["acct-a"]', account_selection_strategy: '"ordered_first_available"', allow_borrow_expiring: "true", machine: '"m1"',
    }));
    expect(chainOf(await load(text), "fb_probe")[1]).toEqual(expect.objectContaining({ aiProgram: "claude_code", model: "claude-opus-5-5" }));
  });

  it.each([
    ["id", '"other"'], ["layer", "1"], ["kind", '"side"'], ["min_model_tier", '"light"'], ["heavy_workload", "true"],
    ["can_spawn_children", "true"], ["must_differ_vendor_from", '["worker"]'], ["escalate_questions_to_parent", "true"],
    ["tool_policy", '"worker"'], ["max_concurrent_per_project", "2"], ["extends", '"worker"'], ["fallbacks", "{ inner = { order = 2 } }"],
  ])("禁止覆盖字段 %s：报在该字段那一行", async (key, value) => {
    const text = toml(roleBlock("fb_probe"), fbBlock("fb_probe", "bad", { order: "1", [key]: value }));
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, "[roles.fb_probe.fallbacks.bad]", key)])).toMatchObject({ hit: true });
  });

  it("合法 when.peer_vendor_is 能加载并保留条件", async () => {
    const text = toml(roleBlock("fb_probe"), fbBlock("fb_probe", "alt", {
      order: "1", ai_program: '"claude_code"', model: '"claude-opus-5-5"', when: '{ peer_vendor_is = { role = "worker", vendor = "anthropic" } }',
    }));
    expect(chainOf(await load(text), "fb_probe")[1]?.peer).toEqual({ role: "worker", vendor: "anthropic" });
  });

  it.each([
    { label: "引用不存在的角色", when: '{ peer_vendor_is = { role = "ghost_peer", vendor = "anthropic" } }' },
    { label: "引用子角色而非根角色", when: '{ peer_vendor_is = { role = "peer_child", vendor = "anthropic" } }' },
    { label: "非法厂商", when: '{ peer_vendor_is = { role = "worker", vendor = "acme" } }' },
  ])("非法 when.peer_vendor_is（$label）：报在 when 那一行", async ({ when }) => {
    const text = toml(["[roles.peer_child]", 'extends = "worker"', 'display_name = "Peer child"'],
      roleBlock("fb_probe"), fbBlock("fb_probe", "alt", { order: "1", model: '"claude-sonnet-5-5-high"', when }));
    expect(issueAt(await loadIssues(text), OVERRIDE, [lineOf(text, "[roles.fb_probe.fallbacks.alt]", "when")])).toMatchObject({ hit: true });
  });
});

describe("#1160 本机覆盖按 <fid> 合并备选", () => {
  const defaults = toml(roleBlock("fb_layer"),
    fbBlock("fb_layer", "alt_a", { order: "1", model: '"claude-sonnet-5-5-high"' }),
    fbBlock("fb_layer", "alt_b", { order: "2", ai_program: '"claude_code"', model: '"claude-sonnet-5-5"' }),
    fbBlock("fb_layer", "alt_c", { order: "3", ai_program: '"claude_code"', model: '"claude-opus-5-5"' }));

  it("只改某条备选的单个字段，其余字段与其他备选照旧", async () => {
    const chain = chainOf(await load(toml(["[roles.fb_layer.fallbacks.alt_b]", 'model = "claude-opus-5-5"']), defaults), "fb_layer");
    expect(chain.map((step) => `${String(step.fid)}:${step.aiProgram}/${step.model}`)).toEqual([
      "null:agy/gemini-4-neon-high", "alt_a:agy/claude-sonnet-5-5-high", "alt_b:claude_code/claude-opus-5-5", "alt_c:claude_code/claude-opus-5-5",
    ]);
  });

  it("remove = true 删掉那条备选", async () => {
    const chain = chainOf(await load(toml(["[roles.fb_layer.fallbacks.alt_a]", "remove = true"]), defaults), "fb_layer");
    expect(fids(chain)).toEqual([null, "alt_b", "alt_c"]);
  });

  it("本机改 order 后按合并结果重新排序", async () => {
    const chain = chainOf(await load(toml(["[roles.fb_layer.fallbacks.alt_a]", "order = 5"]), defaults), "fb_layer");
    expect(fids(chain)).toEqual([null, "alt_b", "alt_c", "alt_a"]);
  });

  it("备选里出现未知字段时，提示列出允许覆盖的字段名单", async () => {
    const text = toml(roleBlock("fb_hint"), fbBlock("fb_hint", "alt", { order: "1", bogus_field: "true" }));
    const issues = await loadIssues(text);
    const hit = issues.find((issue) => issue.path === "roles.fb_hint.fallbacks.alt.bogus_field");
    expect(hit?.line).toBe(lineOf(text, "[roles.fb_hint.fallbacks.alt]", "bogus_field"));
    expect(hit?.hint).toContain("A fallback may only set");
    expect(hit?.hint).toContain("account_selection_strategy");
  });
});

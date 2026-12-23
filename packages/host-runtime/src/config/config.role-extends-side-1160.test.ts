// #1160 验收测试（第 2 份：extends 静态继承与环检测、旁活角色 kind = "side"、仓库默认表角色策略基线）。
// 读法、报错行号与 fallbacks 加载形状的约定同第 1 份（config.model-tiers-fallbacks-1160.test.ts 文件头），另外这样定：
// - extends 出错报在出错的那条 extends 行；父角色不存在时 message 点名缺的父角色，成环时 message 至少点名环上一个角色。
// - 加载后的角色条目带 rootRoleId（根角色就是自己，子角色是继承链最顶上的那个根角色）和 kind。
// - kind = "side" 违规：layer 不是 1 报在 layer 行或 kind 行且 message 提到 layer；can_spawn_children = true 报在该行或 kind 行
//   且 message 提到 spawn/children；经 extends 改 kind 报在子角色的 kind 行；被 workflow.*.owner_role 引用报在那条 owner_role 行。
// - 默认表按「工人是哪家」分支核对：某家分支 = [主配置, ...按 order 排好的备选] 里没有 when、或 when.peer_vendor_is.vendor
//   等于该家，且自身厂商（resolveModelVendor）不等于该家的候选，顺序不变。
import { readFileSync } from "node:fs";
import { resolveModelVendor } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  type LoadedOrchestrationConfig,
  type OrchestrationConfigIssue,
} from "../index.ts";

const LOCAL = "/virtual/orca-1160-roles/orchestration.toml";
const ROLE_LINES: readonly string[] = [
  "layer = 2", 'display_name = "Probe"', 'summary = "Acceptance probe role for #1160."',
  'invocation = "cli"', 'ai_program = "agy"', 'model = "gemini-4-neon-high"', 'tool_policy = "read_only"',
];
const SIDE_LINES: readonly string[] = ROLE_LINES.map((line) => (line === "layer = 2" ? "layer = 1" : line));
const FAMILIES = ["opus", "sonnet", "haiku", "helium", "neon", "carbon"] as const;
const AnyRecord = z.record(z.string(), z.unknown());
const PeerSchema = z.object({ role: z.string(), vendor: z.string() });
const TierTableSchema = z.record(z.string(), z.array(z.string()));

type Role = LoadedOrchestrationConfig["roles"][number];
interface Candidate { readonly key: string; readonly aiProgram: string; readonly model: string; readonly peer: z.infer<typeof PeerSchema> | null }

function block(header: string, lines: readonly string[]): string {
  return [header, ...lines].join("\n");
}

function local(...blocks: readonly string[]): string {
  return `# #1160 roles probe\n\n${blocks.join("\n\n")}\n`;
}

function lineNo(text: string, line: string, after?: string): number {
  const all = text.split("\n");
  const from = after === undefined ? 0 : all.indexOf(after);
  const index = from < 0 ? -1 : all.indexOf(line, from);
  if (index < 0) throw new Error(`测试数据里找不到「${line}」${after === undefined ? "" : `（在 ${after} 之后）`}`);
  return index + 1;
}

async function issuesOf(text: string): Promise<readonly OrchestrationConfigIssue[]> {
  try {
    await loadOrchestrationConfig({ localOverrideToml: text, localOverridePath: LOCAL });
  } catch (error: unknown) {
    if (error instanceof OrchestrationConfigError) return error.issues;
    throw error;
  }
  throw new Error("预期抛出 OrchestrationConfigError，实际加载成功");
}

async function localIssue(text: string, lines: readonly number[], mention?: RegExp): Promise<{ readonly found: boolean; readonly issues: readonly OrchestrationConfigIssue[] }> {
  const issues = await issuesOf(text);
  const found = issues.some((issue) => issue.source === LOCAL && issue.line !== null && lines.includes(issue.line)
    && (mention === undefined || mention.test(issue.message)));
  return { found, issues };
}

function roleOf(config: LoadedOrchestrationConfig, id: string): Role {
  const role = config.roles.find((entry) => entry.id === id);
  if (role === undefined) throw new Error(`加载结果里没有角色 ${id}`);
  return role;
}

function candidates(config: LoadedOrchestrationConfig, id: string): readonly Candidate[] {
  const role = roleOf(config, id);
  const raw: unknown = Reflect.get(role, "fallbacks") ?? {};
  const list: (readonly [string, Record<string, unknown>])[] = Array.isArray(raw)
    ? raw.map((item, index) => [String(index), AnyRecord.parse(item)] as const)
    : Object.entries(AnyRecord.parse(raw)).map(([key, item]) => [key, AnyRecord.parse(item)] as const);
  const text = (rec: Record<string, unknown>, ...keys: readonly string[]): string | undefined =>
    keys.map((key) => rec[key]).find((value): value is string => typeof value === "string");
  const fallbacks = list.map(([key, rec]): Candidate => {
    const when = AnyRecord.safeParse(rec["when"]);
    const peer = PeerSchema.safeParse(when.success ? (when.data["peerVendorIs"] ?? when.data["peer_vendor_is"]) : undefined);
    return { key, aiProgram: text(rec, "aiProgram", "ai_program") ?? role.aiProgram, model: text(rec, "model") ?? role.model, peer: peer.success ? peer.data : null };
  });
  return [{ key: "main", aiProgram: role.aiProgram, model: role.model, peer: null }, ...fallbacks];
}

function label(candidate: Candidate): string {
  const family = candidate.model === "gemini-app-carbon" ? candidate.model : FAMILIES.find((name) => candidate.model.includes(name));
  return `${candidate.aiProgram}/${family ?? candidate.model}`;
}

function vendorBranch(config: LoadedOrchestrationConfig, id: string, workerVendor: string): readonly string[] {
  return candidates(config, id).filter((candidate) => {
    const program = config.aiPrograms.find((entry) => entry.id === candidate.aiProgram);
    const vendor = program === undefined ? null : resolveModelVendor(candidate.model, program);
    return (candidate.peer === null || candidate.peer.vendor === workerVendor) && vendor !== workerVendor;
  }).map(label);
}

function tierOf(config: LoadedOrchestrationConfig, model: string): string | null {
  const tiers = TierTableSchema.parse(Reflect.get(config, "modelTiers"));
  let best: { readonly tier: string; readonly length: number } | null = null;
  for (const [tier, prefixes] of Object.entries(tiers)) {
    for (const prefix of prefixes.filter((item) => model.toLowerCase().startsWith(item.toLowerCase()))) {
      if (best === null || prefix.length > best.length) best = { tier, length: prefix.length };
    }
  }
  return best?.tier ?? null;
}

describe("#1160 extends：父角色存在性与环检测", () => {
  it.each<{ readonly label: string; readonly edges: Readonly<Record<string, string>>; readonly mention: RegExp }>([
    { label: "父角色不存在", edges: { ext_orphan: "ghost_parent" }, mention: /ghost_parent/u },
    { label: "直接自环 a -> a", edges: { cyc_self: "cyc_self" }, mention: /cyc_self/u },
    { label: "两跳成环 a -> b -> a", edges: { cyc_alpha: "cyc_beta", cyc_beta: "cyc_alpha" }, mention: /cyc_alpha|cyc_beta/u },
    { label: "三跳成环 x -> y -> z -> x", edges: { cyc_x: "cyc_y", cyc_y: "cyc_z", cyc_z: "cyc_x" }, mention: /cyc_[xyz]/u },
  ])("$label：报在 extends 行", async ({ edges, mention }) => {
    const text = local(...Object.entries(edges).map(([id, parent]) => block(`[roles.${id}]`, [...ROLE_LINES, `extends = "${parent}"`])));
    const lines = Object.entries(edges).map(([id, parent]) => lineNo(text, `extends = "${parent}"`, `[roles.${id}]`));
    expect(await localIssue(text, lines, mention)).toMatchObject({ found: true });
  });

  it("多层继承自顶向下展开：孙角色拿到父、祖父的字段与备选，rootRoleId 记成根角色", async () => {
    const config = await loadOrchestrationConfig({
      localOverrideToml: local(
        block("[roles.ext_child]", ['extends = "worker"', 'model = "gemini-4-neon-high"', 'display_name = "Ext child"']),
        block("[roles.ext_gc]", ['extends = "ext_child"', 'display_name = "Ext grandchild"']),
      ),
      localOverridePath: LOCAL,
    });
    const grandchild = roleOf(config, "ext_gc");
    expect(grandchild).toEqual(expect.objectContaining({
      displayName: "Ext grandchild", model: "gemini-4-neon-high", aiProgram: "agy", layer: 2, toolPolicy: "worker",
    }));
    expect(candidates(config, "ext_gc").slice(1).map(label)).toEqual(candidates(config, "worker").slice(1).map(label));
    expect(["worker", "ext_child", "ext_gc"].map((id): unknown => Reflect.get(roleOf(config, id), "rootRoleId"))).toEqual(["worker", "worker", "worker"]);
  });

  it.each<{ readonly label: string; readonly parent: string; readonly kindLine: string; readonly extra: readonly string[] }>([
    { label: "普通角色的子角色改成 side", parent: "worker", kindLine: 'kind = "side"', extra: [] },
    { label: "旁活角色的子角色改回 work_group", parent: "side_parent", kindLine: 'kind = "work_group"', extra: [block("[roles.side_parent]", [...SIDE_LINES, 'kind = "side"'])] },
  ])("经 extends 改 kind（$label）：报在子角色的 kind 行", async ({ parent, kindLine, extra }) => {
    const text = local(...extra, block("[roles.kind_child]", [`extends = "${parent}"`, 'display_name = "Kind child"', kindLine]));
    expect(await localIssue(text, [lineNo(text, kindLine, "[roles.kind_child]")])).toMatchObject({ found: true });
  });
});

describe("#1160 旁活角色 kind = \"side\"", () => {
  const side = (lines: readonly string[]): string => block("[roles.side_probe]", lines);

  it("第一层、不能起下级的旁活角色能加载，kind 记成 side", async () => {
    const config = await loadOrchestrationConfig({
      localOverrideToml: local(side([...SIDE_LINES, 'kind = "side"', "can_spawn_children = false"])), localOverridePath: LOCAL,
    });
    expect(Reflect.get(roleOf(config, "side_probe"), "kind")).toBe("side");
  });

  it("layer = 2 不行：报在 layer 行或 kind 行", async () => {
    const text = local(side([...ROLE_LINES, 'kind = "side"']));
    expect(await localIssue(text, [lineNo(text, "layer = 2"), lineNo(text, 'kind = "side"')], /layer/iu)).toMatchObject({ found: true });
  });

  it("can_spawn_children = true 不行：报在该行或 kind 行", async () => {
    const text = local(side([...SIDE_LINES, 'kind = "side"', "can_spawn_children = true"]));
    expect(await localIssue(text, [lineNo(text, "can_spawn_children = true"), lineNo(text, 'kind = "side"')], /spawn|children/iu)).toMatchObject({ found: true });
  });

  it("不能当 workflow 节点的 owner_role：报在 owner_role 行", async () => {
    const text = local(side([...SIDE_LINES, 'kind = "side"']), block("[workflow.write_tests]", ['owner_role = "side_probe"']));
    expect(await localIssue(text, [lineNo(text, 'owner_role = "side_probe"')])).toMatchObject({ found: true });
  });
});

describe("#1160 仓库默认表角色策略基线（ADR 0032 §4.1）", () => {
  const defaults = async (): Promise<LoadedOrchestrationConfig> => loadOrchestrationConfig({});

  it("六个基线角色都在，最低模型档按基线", async () => {
    const config = await defaults();
    const ids = ["worker", "worker_complex", "reviewer", "verifier", "lead", "dispatcher"];
    expect(ids.map((id): unknown => Reflect.get(roleOf(config, id), "minModelTier"))).toEqual(["light", "medium", "medium", "medium", "medium", "medium"]);
  });

  it("worker：Helium → Sonnet（agy）→ Sonnet（claude_code）；worker_complex 继承自 worker、剔除轻档", async () => {
    const config = await defaults();
    expect(candidates(config, "worker").map(label)).toEqual(["agy/helium", "agy/sonnet", "claude_code/sonnet"]);
    expect(tierOf(config, roleOf(config, "worker").model)).toBe("light");
    expect(candidates(config, "worker_complex").map(label)).toEqual(["agy/neon", "agy/sonnet", "claude_code/sonnet"]);
    expect(candidates(config, "worker_complex").map((candidate) => tierOf(config, candidate.model))).not.toContain("light");
    expect(Reflect.get(roleOf(config, "worker_complex"), "rootRoleId")).toBe("worker");
  });

  it("reviewer：Gemini 写的单仅用 Opus（claude_code），不配 Sonnet 备选；Claude 写的单用 Gemini App Carbon → Neon", async () => {
    const config = await defaults();
    expect(vendorBranch(config, "reviewer", "google")).toEqual(["claude_code/opus"]);
    expect(candidates(config, "reviewer").map(label).filter((name) => name.endsWith("/sonnet"))).toEqual([]);
    expect(vendorBranch(config, "reviewer", "anthropic")).toEqual(["gemini_app/gemini-app-carbon", "agy/neon"]);
    expect(candidates(config, "reviewer").flatMap((candidate) => (candidate.peer === null ? [] : [candidate.peer.role]))).toEqual(["worker", "worker"]);
  });

  it("verifier：Gemini 写的单验收仅用 Opus（claude_code），不配 Sonnet 备选；Claude 写的单用 Gemini App Carbon → Neon", async () => {
    const config = await defaults();
    expect(vendorBranch(config, "verifier", "google")).toEqual(["claude_code/opus"]);
    expect(candidates(config, "verifier").map(label).filter((name) => name.endsWith("/sonnet"))).toEqual([]);
    expect(vendorBranch(config, "verifier", "anthropic")).toEqual(["gemini_app/gemini-app-carbon", "agy/neon"]);
  });

  it("lead 与 dispatcher：Neon（agy），能起下级、锁主控机", async () => {
    const config = await defaults();
    for (const id of ["lead", "dispatcher"]) {
      expect(candidates(config, id).map(label)).toEqual(["agy/neon"]);
      expect(roleOf(config, id)).toEqual(expect.objectContaining({ canSpawnChildren: true }));
      expect([undefined, "m1"]).toContain(roleOf(config, id).machine);
    }
  });

  it("默认表零账号短名、零真实设备名、不引入 @dev", async () => {
    const config = await defaults();
    expect(config.roles.filter((role) => role.accountAlias !== undefined || (role.machine ?? "m1") !== "m1").map((role) => role.id)).toEqual([]);
    const raw = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
    expect(raw).not.toMatch(/^\s*account_alias\s*=/mu);
    expect(raw).not.toContain("@dev");
    expect([...raw.matchAll(/^\s*(?:default_)?machine\s*=\s*"([^"]*)"/gmu)].map((match) => match[1]).filter((value) => value !== "m1")).toEqual([]);
  });
});

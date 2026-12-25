import { readFileSync } from "node:fs";
import { resolveRoleCandidates, type RoleEntry } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  resolveEffectiveOrchestrationRoleIds,
  type LoadOrchestrationConfigOptions,
  type LoadedOrchestrationConfig,
  type OrchestrationConfigIssue,
} from "../config/orchestration-config.ts";

const LOCAL = "override.toml";
const DEFAULTS = "orchestration-tables.toml";
const defaultsToml = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");

const load = (text: string, options: LoadOrchestrationConfigOptions = {}): Promise<LoadedOrchestrationConfig> =>
  loadOrchestrationConfig({ localOverrideToml: text, localOverridePath: LOCAL, ...options });

async function issuesOf(text: string, options: LoadOrchestrationConfigOptions = {}): Promise<readonly OrchestrationConfigIssue[]> {
  try {
    await load(text, options);
  } catch (err: unknown) {
    if (err instanceof OrchestrationConfigError) return err.issues;
    throw err;
  }
  throw new Error("Expected OrchestrationConfigError but config loaded successfully");
}

function roleOf(config: LoadedOrchestrationConfig, id: string): RoleEntry {
  const role = config.roles.find((entry) => entry.id === id);
  if (role === undefined) throw new Error(`role ${id} not loaded`);
  return role;
}

const fallbackIds = (role: RoleEntry): readonly string[] => (role.fallbacks ?? []).map((fallback) => fallback.id);

/** 1-based line of `line`, searched from the line `after` onwards. */
function lineNo(text: string, line: string, after?: string): number {
  const lines = text.split("\n");
  const from = after === undefined ? 0 : lines.indexOf(after);
  const index = lines.indexOf(line, from);
  if (from < 0 || index < 0) throw new Error(`missing line ${line}`);
  return index + 1;
}

const probe = (id: string, ...extra: readonly string[]): string => [
  `[roles.${id}]`, "layer = 2", 'display_name = "Probe"', 'summary = "Probe."', 'invocation = "cli"', 'ai_program = "agy"',
  'tool_policy = "read_only"', ...extra,
].join("\n");

describe("#1160 removing fallbacks", () => {
  it("removes a fallback inherited from the parent without touching the parent", async () => {
    const config = await load("[roles.worker_complex.fallbacks.sonnet_agy]\nremove = true");
    expect(fallbackIds(roleOf(config, "worker_complex"))).toEqual(["sonnet_claude_code"]);
    expect(fallbackIds(roleOf(config, "worker"))).toEqual(["sonnet_agy", "sonnet_claude_code"]);
    expect(JSON.stringify(config.roles)).not.toContain('"remove"');
  });

  it("removes a fallback from both the child's own default layer and its parent, and hides it from grandchildren", async () => {
    const extra = '\n[roles.worker_complex.fallbacks.sonnet_agy]\norder = 7\n\n[roles.grandchild]\nextends = "worker_complex"\n';
    const config = await load("[roles.worker_complex.fallbacks.sonnet_agy]\nremove = true", { defaultsToml: defaultsToml + extra });
    expect(fallbackIds(roleOf(config, "worker_complex"))).toEqual(["sonnet_claude_code"]);
    expect(fallbackIds(roleOf(config, "grandchild"))).toEqual(["sonnet_claude_code"]);
  });

  it("lets a later layer write a removed fallback again, and drops remove = false", async () => {
    const extra = "\n[roles.worker_complex.fallbacks.sonnet_agy]\nremove = true\n";
    const config = await load(
      "[roles.worker_complex.fallbacks.sonnet_agy]\norder = 9\n[roles.worker.fallbacks.sonnet_agy]\nremove = false",
      { defaultsToml: defaultsToml + extra },
    );
    expect(fallbackIds(roleOf(config, "worker_complex"))).toEqual(["sonnet_claude_code", "sonnet_agy"]);
    expect(JSON.stringify(config.roles)).not.toContain('"remove"');
  });

  it("applies the 16-entry and unique-order rules after removal and inheritance", async () => {
    const many = [...Array(14).keys()].map((i) => `[roles.worker_complex.fallbacks.f${String(i)}]\norder = ${String(i + 10)}`);
    expect(roleOf(await load(many.join("\n")), "worker_complex").fallbacks).toHaveLength(16);
    const over = [...many, "[roles.worker_complex.fallbacks.f14]\norder = 40"].join("\n");
    const [tooMany] = await issuesOf(over);
    expect(tooMany).toMatchObject({ source: LOCAL, line: 2 });
    expect(tooMany?.message).toContain("16");
    expect(roleOf(await load(`${over}\n[roles.worker_complex.fallbacks.sonnet_agy]\nremove = true`), "worker_complex").fallbacks).toHaveLength(16);

    const clash = "[roles.worker_complex.fallbacks.mine]\norder = 2";
    expect(await issuesOf(clash)).toContainEqual(expect.objectContaining({ source: LOCAL, line: 2, path: "roles.worker_complex.fallbacks.mine.order" }));
    expect(fallbackIds(roleOf(await load(`${clash}\n[roles.worker_complex.fallbacks.sonnet_claude_code]\nremove = true`), "worker_complex")))
      .toEqual(["sonnet_agy", "mine"]);
  });
});

describe("#1160 issue lines follow each field", () => {
  it("reports the layer that holds the offending field when a fallback is split across both files", async () => {
    const localModel = '[roles.reviewer.fallbacks.neon_agy]\nmodel = "gemini-helium-high"';
    expect(await issuesOf(localModel)).toEqual([expect.objectContaining({ source: LOCAL, line: 2, path: "roles.reviewer.fallbacks.neon_agy.model" })]);

    const localOrder = '[roles.worker]\nmin_model_tier = "strong"\nmodel = "claude-opus-5-5"\n[roles.worker_complex]\nremove = true\n[roles.worker.fallbacks.sonnet_agy]\norder = 5';
    const line = lineNo(defaultsToml, 'model = "claude-sonnet-5-5-high"', "[roles.worker.fallbacks.sonnet_agy]");
    expect(await issuesOf(localOrder)).toContainEqual(expect.objectContaining({ source: DEFAULTS, line, path: "roles.worker.fallbacks.sonnet_agy.model" }));
  });

  it("names the role that defines an inherited fallback, even two levels up, and not when the child overrides the field", async () => {
    const base = [
      probe("base", 'model = "gemini-helium-high"'), "[roles.base.fallbacks.cheap]", "order = 1", 'model = "gemini-helium-high"',
      "[roles.middle]", 'extends = "base"', "[roles.leaf]", 'extends = "middle"', 'model = "gemini-4-neon-high"', 'min_model_tier = "medium"',
    ].join("\n");
    const inherited = await issuesOf(base);
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({
      source: LOCAL, line: lineNo(base, 'model = "gemini-helium-high"', "[roles.base.fallbacks.cheap]"),
      path: "roles.leaf.fallbacks.cheap.model",
    });
    expect(inherited[0]?.message).toContain("(inherited from base)");

    const own = `${base}\n[roles.leaf.fallbacks.cheap]\nmodel = "claude-haiku-5"`;
    const issues = await issuesOf(own);
    expect(issues[0]).toMatchObject({ source: LOCAL, line: lineNo(own, 'model = "claude-haiku-5"') });
    expect(issues[0]?.message).not.toContain("inherited from");
  });

  it("locates fallbacks written under [[roles]] elements and inside inline tables", async () => {
    const array = '[[roles]]\nid = "lead"\n\n[[roles]]\nid = "worker"\n[roles.fallbacks.bad]\norder = 0';
    expect((await issuesOf(array))[0]).toMatchObject({ source: LOCAL, line: 7 });
    const inline = "[roles.worker]\nfallbacks = { bad = { order = 0 } }";
    expect((await issuesOf(inline))[0]).toMatchObject({ source: LOCAL, line: 2 });
  });
});

describe("#1160 issue lines of rejected and removed fallbacks", () => {
  it("reports both fallbacks that share an order, so the local line is always among them", async () => {
    const issues = await issuesOf("[roles.reviewer.fallbacks.neon_agy]\norder = 1");
    const line = lineNo(defaultsToml, "order = 1", "[roles.reviewer.fallbacks.carbon_gemini_app]");
    expect(issues.map((issue) => `${issue.source}:${String(issue.line)}`).sort()).toEqual([`${DEFAULTS}:${String(line)}`, `${LOCAL}:2`].sort());
  });

  it.each([
    'machine = "@dev"', 'model = "opus"', 'model = "claude-latest"', 'model = ""', 'account_alias = "123"', "account_alias = []", 'ai_program = "Bad Id"',
  ])("reports a malformed fallback value %s on its own line", async (field) => {
    const issues = await issuesOf(`[roles.worker]\nsummary = "Local."\n[roles.worker.fallbacks.sonnet_agy]\n${field}`);
    expect(issues[0]).toMatchObject({ source: LOCAL, line: 4, path: `roles.worker.fallbacks.sonnet_agy.${field.split(" ")[0] ?? ""}` });
  });

  it.each([
    { label: "child", removed: "worker", rewritten: "worker_complex", chain: "" },
    { label: "grandchild", removed: "worker", rewritten: "grandchild", chain: '[roles.grandchild]\nextends = "worker_complex"\n' },
    { label: "grandchild of the removing role", removed: "worker_complex", rewritten: "grandchild", chain: '[roles.grandchild]\nextends = "worker_complex"\n' },
  ])("forgets the removed fallback when a $label writes it again without order", async ({ removed, rewritten, chain }) => {
    const header = `[roles.${rewritten}.fallbacks.sonnet_agy]`;
    const written = 'model = "claude-sonnet-5-5-high"';
    const text = `${chain}[roles.${removed}.fallbacks.sonnet_agy]\nremove = true\n${header}\n${written}`;
    const issues = await issuesOf(text);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ source: LOCAL, line: lineNo(text, written, header), path: `roles.${rewritten}.fallbacks.sonnet_agy.order` });
    expect(issues[0]?.message).not.toContain("inherited from");
  });
});

describe("#1160 issue lines of model tiers", () => {
  it("reports both sides of a prefix listed in two tiers", async () => {
    const text = '[model_tiers]\nstrong = ["claude-opus-", "gemini-app-carbon", "Claude-Sonnet-"]';
    const issues = await issuesOf(text);
    expect(issues.map((issue) => `${issue.source}:${String(issue.line)}`).sort()).toEqual([
      `${DEFAULTS}:${String(lineNo(defaultsToml, 'medium = ["claude-sonnet-", "gemini-4-neon-", "gemini-neon-", "gemini-app-neon"]'))}`, `${LOCAL}:2`,
    ].sort());
  });

  it("tells the owner how to classify a model no tier knows", async () => {
    const issues = await issuesOf('[roles.worker]\nai_program = "codex"\nmodel = "gpt-5-codex"');
    expect(issues[0]).toMatchObject({ source: LOCAL, line: 3 });
    expect(issues[0]?.hint).toContain("[model_tiers]");
    const tiers = '[model_tiers]\nlight = ["claude-haiku-", "gemini-4-helium-", "gemini-helium-", "gpt-"]';
    expect(roleOf(await load(`${tiers}\n[roles.worker]\nai_program = "codex"\nmodel = "gpt-5-codex"`), "worker").model).toBe("gpt-5-codex");
  });
});

describe("#1160 extends", () => {
  it("does not leak environment overrides to child roles and blames the variable for tier violations", async () => {
    const config = await load("", { env: { ORCA_ROLE_WORKER_MODEL: "claude-haiku-5", ORCA_ROLE_WORKER_MACHINE: "build-box" } });
    expect(roleOf(config, "worker")).toMatchObject({ model: "claude-haiku-5", machine: "build-box" });
    expect(roleOf(config, "worker_complex").machine).toBeUndefined();
    expect(await issuesOf("", { env: { ORCA_ROLE_WORKER_COMPLEX_MODEL: "claude-haiku-5" } }))
      .toEqual([expect.objectContaining({ source: "env:ORCA_ROLE_WORKER_COMPLEX_MODEL", line: null })]);
  });

  it("recognizes roles that only declare extends when resolving effective role ids", () => {
    const ids = resolveEffectiveOrchestrationRoleIds({ localOverrideToml: '[roles.worker_docs]\nextends = "worker"' });
    expect(ids.has("worker_complex")).toBe(true);
    expect(ids.has("worker_docs")).toBe(true);
  });

  it("rejects hand-written root roles and fallbacks that are not keyed tables", async () => {
    expect((await issuesOf('[roles.worker]\nroot_role_id = "lead"'))[0]).toMatchObject({ source: LOCAL, line: 2 });
    expect((await issuesOf("[roles.worker]\nfallbacks = 3"))[0]).toMatchObject({ source: LOCAL, line: 2 });
  });
});

const binding = (alias: string, ref: string, lendable = false): string => [
  "[[account_bindings]]", 'machine_id = "m1"', `account_alias = "${alias}"`, 'adapter = "cswap"', `account_ref = "${ref}"`,
  ...(lendable ? ["lendable = true"] : []),
].join("\n");

describe("#1160 accounts of fallbacks", () => {
  it("loads the default table with two local reviewer accounts and drops them where the AI program changes", async () => {
    const sameProgram = '[roles.reviewer.fallbacks.same_program]\norder = 3\nai_program = "claude_code"\nmodel = "claude-opus-5-5"';
    const reviewer = roleOf(await load(`[roles.reviewer]\naccount_alias = ["acct-a", "acct-b"]\n${sameProgram}`), "reviewer");
    expect(resolveRoleCandidates(reviewer).map(({ fallback, role }) => [fallback?.id ?? "main", role.accountAlias])).toEqual([
      ["main", ["acct-a", "acct-b"]], ["carbon_gemini_app", undefined], ["neon_agy", undefined], ["same_program", ["acct-a", "acct-b"]],
    ]);
  });

  it("does not inherit the parent's accounts when a child role switches the AI program without naming its own", async () => {
    const child = (id: string, ...lines: readonly string[]): string => [`[roles.${id}]`, 'extends = "worker"', ...lines].join("\n");
    const config = await load([
      '[roles.worker]\naccount_alias = ["acct-a", "acct-b"]',
      child("same_program", 'ai_program = "agy"'),
      child("other_program", 'ai_program = "claude_code"', 'model = "claude-sonnet-5-5"'),
      child("own_account", 'ai_program = "claude_code"', 'model = "claude-sonnet-5-5"', 'account_alias = "acct-c"'),
    ].join("\n"));
    expect(["same_program", "other_program", "own_account"].map((id) => roleOf(config, id).accountAlias)).toEqual([["acct-a", "acct-b"], undefined, "acct-c"]);
  });

  it("checks fallbacks like the main config: one Gemini App account, known program, matching mode, pinned machine", async () => {
    const at = async (role: string, id: string, field: string): Promise<OrchestrationConfigIssue | undefined> =>
      (await issuesOf(`[roles.${role}.fallbacks.${id}]\norder = 9\n${field}`)).find((issue) => issue.line === 3 && issue.source === LOCAL);
    expect((await issuesOf('[roles.reviewer.fallbacks.carbon_gemini_app]\naccount_alias = ["a", "b"]'))[0]).toMatchObject({ source: LOCAL, line: 2 });
    expect((await at("worker", "x", 'ai_program = "ghost"'))?.message).toContain("unknown aiProgram");
    expect((await at("worker", "x", 'ai_program = "gemini_app"'))?.message).toContain("does not match");
    expect((await at("dispatcher", "x", 'machine = "build-box"'))?.message).toContain("must run on");
  });

  it("counts accounts named only by fallbacks in the liaison guards", async () => {
    const liaison = '[roles.liaison.fallbacks.alt]\norder = 1\naccount_alias = "desk"';
    const lendable = `${liaison}\n${binding("desk", "1", true)}`;
    expect((await issuesOf(lendable))[0]).toMatchObject({ source: LOCAL, line: lineNo(lendable, "lendable = true") });

    const warnings: unknown[] = [];
    const overlap = `${liaison}\n[roles.worker_complex.fallbacks.sonnet_agy]\naccount_alias = "desk"\n${binding("desk", "1")}`;
    await load(overlap, { onWarning: (warning) => { warnings.push(warning); } });
    expect(warnings).toEqual([expect.objectContaining({ accountAlias: "desk", overlappingRole: "worker_complex" })]);
  });
});

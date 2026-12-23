import { describe, expect, it } from "vitest";
import {
  AiProgramTableSchema,
  FixedModelIdSchema,
  ORCHESTRATION_MERGE_DEFAULTS,
  OrchestrationMergeConfigSchema,
  OrchestrationTablesSchema,
  ProjectOverridesTableSchema,
  RoleTableSchema,
  WorkflowTableSchema,
  inferProjectMergeMethod,
  resolveModelVendor,
  resolveRoleCandidates,
  type AiProgramEntry,
  type RoleEntry,
  type WorkflowNode,
} from "../index.ts";

function makeProgram(id: string, extra: Partial<AiProgramEntry> = {}): AiProgramEntry {
  return {
    id,
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:claude_code",
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai", o: "openai" },
    statusReporting: "osc7501",
    ...extra,
  };
}

function makeRole(id: string, extra: Partial<RoleEntry> = {}): RoleEntry {
  return {
    id,
    layer: 2,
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

function makeNode(id: string, order: number, extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id,
    order,
    ownerRole: "liaison",
    inputs: [],
    outputs: [],
    handoffTo: [],
    checks: [],
    ...extra,
  };
}

describe("FixedModelIdSchema floating alias rejection", () => {
  it.each([
    "",
    "latest",
    "auto",
    "default",
    "gemini-flash-latest",
    "claude-3-5-sonnet-latest",
    "chatgpt-4o-latest",
    "claude-sonnet:latest",
    "opus",
    "sonnet",
    "haiku",
    "flash",
    "pro",
    "mini",
    "nano",
    "opusplan",
    "sonnet[1m]",
    "opus[1m]",
    "best",
    "flash-lite",
    "fable",
    "fable[1m]",
  ])("rejects ambiguous or floating model id %j", (model) => {
    expect(FixedModelIdSchema.safeParse(model).success).toBe(false);
  });

  it.each([
    "claude-opus-5-5",
    "gemini-4-neon-high",
    "gemini-helium-high",
    "o3-mini",
    "gpt-5.5-codex",
  ])("accepts pinned model id %j", (model) => {
    expect(FixedModelIdSchema.safeParse(model).success).toBe(true);
  });
});

describe("table integrity invariants", () => {
  it("rejects mustDifferVendorFrom self-reference and unknown role reference", () => {
    const selfRef = RoleTableSchema.safeParse([
      makeRole("liaison", { layer: 1 }),
      makeRole("reviewer", { mustDifferVendorFrom: ["reviewer"] }),
    ]);
    expect(selfRef.success).toBe(false);

    const unknownRef = RoleTableSchema.safeParse([
      makeRole("liaison", { layer: 1 }),
      makeRole("reviewer", { mustDifferVendorFrom: ["ghost"] }),
    ]);
    expect(unknownRef.success).toBe(false);
  });

  it("rejects duplicate ids across all three tables and duplicate workflow orders", () => {
    expect(
      RoleTableSchema.safeParse([makeRole("liaison", { layer: 1 }), makeRole("liaison", { layer: 1 })]).success,
    ).toBe(false);
    expect(
      AiProgramTableSchema.safeParse([makeProgram("agy"), makeProgram("agy")]).success,
    ).toBe(false);
    expect(
      WorkflowTableSchema.safeParse([makeNode("step_a", 1), makeNode("step_a", 2)]).success,
    ).toBe(false);
    expect(
      WorkflowTableSchema.safeParse([makeNode("step_a", 1), makeNode("step_b", 1)]).success,
    ).toBe(false);
  });

  it("rejects workflow handoffTo pointing to an unknown node id", () => {
    const res = WorkflowTableSchema.safeParse([
      makeNode("open_issue", 1, { handoffTo: ["missing_node"] }),
    ]);
    expect(res.success).toBe(false);
  });

  it("rejects role invocation mismatched with aiProgram mode", () => {
    const res = OrchestrationTablesSchema.safeParse({
      roles: [makeRole("liaison", { layer: 1, invocation: "gemini_app", aiProgram: "claude_code" })],
      aiPrograms: [makeProgram("claude_code")],
      workflow: [makeNode("open_issue", 1)],
      reportKinds: ["done", "decide", "stuck"],
    });
    expect(res.success).toBe(false);
  });
});

describe("resolveModelVendor and inferProjectMergeMethod edge cases", () => {
  it("enforces word boundary for single-letter vendor prefix o", () => {
    const program = makeProgram("codex");
    expect(resolveModelVendor("o3", program)).toBe("openai");
    expect(resolveModelVendor("o4-mini", program)).toBe("openai");
    expect(resolveModelVendor("opus-4", program)).toBeNull();
  });

  it("returns explicit error for invalid merge override or repo allowing none", () => {
    const squashOnly = { allowRebaseMerge: false, allowSquashMerge: true, allowMergeCommit: false };
    const noneAllowed = { allowRebaseMerge: false, allowSquashMerge: false, allowMergeCommit: false };

    const invalid = inferProjectMergeMethod(squashOnly, "fast-forward");
    expect(invalid.ok).toBe(false);

    const noMethod = inferProjectMergeMethod(noneAllowed);
    expect(noMethod.ok).toBe(false);

    expect(inferProjectMergeMethod(squashOnly, "squash")).toEqual({ ok: true, method: "squash" });
  });
});

describe("OrchestrationMergeConfigSchema and ProjectOverridesTableSchema", () => {
  it("applies defaults and rejects out-of-range or unknown keys", () => {
    expect(OrchestrationMergeConfigSchema.parse({})).toEqual(ORCHESTRATION_MERGE_DEFAULTS);
    expect(OrchestrationMergeConfigSchema.safeParse({ defaultWaitMinutes: 0 }).success).toBe(false);
    expect(OrchestrationMergeConfigSchema.safeParse({ defaultWaitMinutes: 1441 }).success).toBe(false);
    expect(OrchestrationMergeConfigSchema.safeParse({ pollIntervalSeconds: 601 }).success).toBe(false);
    expect(OrchestrationMergeConfigSchema.safeParse({ githubRetryAttempts: 21 }).success).toBe(false);
    expect(OrchestrationMergeConfigSchema.safeParse({ githubRetryBackoffSeconds: 121 }).success).toBe(false);
    expect(OrchestrationMergeConfigSchema.safeParse({ unknownField: 1 }).success).toBe(false);
  });

  it("rejects duplicate or blank project override ids (case-insensitive for repo slugs) and keeps OrchestrationTablesSchema backward compatible", () => {
    expect(ProjectOverridesTableSchema.safeParse([{ id: "  " }]).success).toBe(false);
    expect(
      ProjectOverridesTableSchema.safeParse([
        { id: "example/repo", mergeMethod: "rebase" },
        { id: "example/repo", mergeMethod: "squash" },
      ]).success,
    ).toBe(false);
    expect(
      ProjectOverridesTableSchema.safeParse([
        { id: "Example/Repo", mergeMethod: "rebase" },
        { id: "example/repo", mergeMethod: "squash" },
      ]).success,
    ).toBe(false);
    expect(
      ProjectOverridesTableSchema.safeParse([
        { id: "ProjectA", mergeMethod: "rebase" },
        { id: "projecta", mergeMethod: "squash" },
      ]).success,
    ).toBe(true);

    const parsed = OrchestrationTablesSchema.safeParse({
      roles: [makeRole("liaison", { layer: 1 })],
      aiPrograms: [makeProgram("claude_code")],
      workflow: [makeNode("open_issue", 1)],
      reportKinds: ["done", "decide", "stuck"],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.merge).toEqual(ORCHESTRATION_MERGE_DEFAULTS);
    expect(parsed.data.projectOverrides).toEqual([]);
  });
});

describe("resolveRoleCandidates (#1160)", () => {
  it("lists the main config first, then complete fallbacks by ascending order", () => {
    const role = makeRole("worker", {
      effort: "high", machine: "build-box", accountAlias: ["a", "b"],
      fallbacks: [
        { id: "late", order: 10, aiProgram: "claude_code", model: "claude-sonnet-5-5" },
        { id: "other_program", order: 2, aiProgram: "agy", model: "gemini-4-neon-high", effort: "low" },
        { id: "named_account", order: 3, aiProgram: "agy", accountAlias: "c" },
      ],
    });
    const candidates = resolveRoleCandidates(role);
    expect(candidates.map(({ fallback, role: r }) => [fallback?.id ?? null, r.aiProgram, r.model, r.effort, r.machine, r.accountAlias])).toEqual([
      [null, "claude_code", "claude-opus-5-5", "high", "build-box", ["a", "b"]],
      ["other_program", "agy", "gemini-4-neon-high", "low", "build-box", undefined],
      ["named_account", "agy", "claude-opus-5-5", "high", "build-box", "c"],
      ["late", "claude_code", "claude-sonnet-5-5", "high", "build-box", ["a", "b"]],
    ]);
    expect(candidates.every(({ role: r }) => r.id === "worker" && !("fallbacks" in r) && !("order" in r))).toBe(true);
  });
});

describe("model tiers recorded in the role table (#1366)", () => {
  it("fills in the tier of the main config and of every fallback, ignoring values handed in", () => {
    const worker = makeRole("worker", {
      model: "claude-sonnet-5-5", modelTier: "light",
      fallbacks: [
        { id: "same_model", order: 1, effort: "low" },
        { id: "stronger", order: 2, model: "claude-opus-5-5", modelTier: "light" },
        { id: "unlisted", order: 3, model: "gpt-9", modelTier: "strong" },
      ],
    });
    const { roles } = OrchestrationTablesSchema.parse({
      modelTiers: { strong: ["claude-opus-"], medium: ["claude-sonnet-"], light: ["claude-haiku-"] },
      roles: [makeRole("liaison"), worker], aiPrograms: [makeProgram("claude_code")],
      workflow: [makeNode("open_issue", 1)], reportKinds: ["done", "decide", "stuck"],
    });
    const parsed = roles.find((role) => role.id === "worker") ?? makeRole("missing");
    expect(resolveRoleCandidates(parsed).map(({ fallback, role }) => [fallback?.id ?? null, role.modelTier])).toEqual([
      [null, "medium"], ["same_model", "medium"], ["stronger", "strong"], ["unlisted", undefined],
    ]);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OrchestrationConfigError,
  loadOrchestrationConfig,
  resolveEffectiveOrchestrationRoleIds,
} from "./orchestration-config.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function expectConfigError(
  options: Parameters<typeof loadOrchestrationConfig>[0],
): Promise<OrchestrationConfigError> {
  try {
    await loadOrchestrationConfig(options);
  } catch (err: unknown) {
    if (err instanceof OrchestrationConfigError) {
      return err;
    }
    throw err;
  }
  throw new Error("Expected OrchestrationConfigError but config loaded successfully");
}

describe("orchestration default tables alignment", () => {
  it("aligns workflow node owners and default role models with dev-trial", async () => {
    const config = await loadOrchestrationConfig();
    const byNode = new Map(config.workflow.map((node) => [node.id, node]));
    expect(byNode.get("decompose")?.order).toBe(2);
    expect(byNode.get("decompose")?.ownerRole).toBe("dispatcher");
    expect(byNode.get("dispatch")?.order).toBe(4);
    expect(byNode.get("dispatch")?.ownerRole).toBe("lead");

    const byRole = new Map(config.roles.map((role) => [role.id, role]));
    expect([byRole.get("liaison")?.aiProgram, byRole.get("liaison")?.model]).toEqual(["claude_code", "claude-opus-5-5"]);
    expect([byRole.get("dispatcher")?.aiProgram, byRole.get("dispatcher")?.model]).toEqual(["agy", "gemini-4-neon-high"]);
    expect([byRole.get("lead")?.aiProgram, byRole.get("lead")?.model]).toEqual(["agy", "gemini-4-neon-high"]);
    expect([byRole.get("verifier")?.aiProgram, byRole.get("verifier")?.model]).toEqual(["claude_code", "claude-opus-5-5"]);
    expect([byRole.get("reviewer")?.aiProgram, byRole.get("reviewer")?.model]).toEqual(["claude_code", "claude-opus-5-5"]);
    expect([byRole.get("worker")?.aiProgram, byRole.get("worker")?.model]).toEqual(["agy", "gemini-helium-high"]);
    expect(config.aiPrograms.some((program) => program.id === "codex")).toBe(true);
  });
});

describe("orchestration merge validation and exact line tracking", () => {
  it("rejects unknown top-level override sections with exact TOML line number", async () => {
    const override = [
      "# comment",
      "[role.worker]",
      'model = "claude-opus-5-5"',
    ].join("\n");
    const err = await expectConfigError({
      localOverrideToml: override,
      localOverridePath: "override.toml",
    });
    expect(err.issues[0]?.line).toBe(2);
    expect(err.issues[0]?.source).toBe("override.toml");
    expect(err.issues[0]?.path).toContain("role");
  });

  it("rejects removed report_contracts section as unknown top-level section", async () => {
    const invalidContract = [
      "[report_contracts.done]",
      "required_fields = []",
    ].join("\n");
    const err = await expectConfigError({
      localOverrideToml: invalidContract,
      localOverridePath: "override.toml",
    });
    expect(err.issues[0]?.source).toBe("override.toml");
    expect(err.issues[0]?.line).toBe(1);
    expect(err.issues[0]?.message).toMatch(/Unknown top-level section/iu);
    expect(err.issues[0]?.path).toBe("report_contracts");
  });
});

describe("orchestration [[roles]] array-of-tables handling", () => {
  it("rejects duplicate ids in [[roles]] array-of-tables syntax", async () => {
    const duplicateRoles = [
      "[[roles]]",
      'id = "worker"',
      'model = "gemini-4-neon-high"',
      "",
      "[[roles]]",
      'id = "worker"',
      'model = "gemini-helium-high"',
    ].join("\n");
    const err = await expectConfigError({
      localOverrideToml: duplicateRoles,
      localOverridePath: "override.toml",
    });
    expect(err.issues[0]?.message).toMatch(/duplicate/iu);
    expect(err.issues[0]?.source).toBe("override.toml");
    expect(err.issues[0]?.line).toBe(6);
  });

  it("points [[roles]] validation errors to the override file line instead of defaults", async () => {
    const override = [
      "# header",
      "",
      "[[roles]]",
      'id = "worker"',
      'model = "latest"',
    ].join("\n");
    const err = await expectConfigError({
      localOverrideToml: override,
      localOverridePath: "override.toml",
    });
    expect(err.issues[0]?.source).toBe("override.toml");
    expect(err.issues[0]?.line).toBe(5);
  });

  it("points missing required fields on a new override row to the override table header", async () => {
    const keyed = ["# header", "[roles.sec]", "layer = 2"].join("\n");
    const keyedErr = await expectConfigError({ localOverrideToml: keyed, localOverridePath: "override.toml" });
    expect(keyedErr.issues[0]?.source).toBe("override.toml");
    expect(keyedErr.issues[0]?.line).toBe(2);

    const arrayed = ["# header", "", "[[roles]]", 'id = "sec"', "layer = 2"].join("\n");
    const arrayErr = await expectConfigError({ localOverrideToml: arrayed, localOverridePath: "override.toml" });
    expect(arrayErr.issues[0]?.source).toBe("override.toml");
    expect(arrayErr.issues[0]?.line).toBe(3);
  });
});

describe("orchestration array element line tracking", () => {
  it("points array element validation errors to the owning assignment line", async () => {
    const override = [
      "# header",
      "[roles.reviewer]",
      'must_differ_vendor_from = ["ghost_role"]',
    ].join("\n");
    const err = await expectConfigError({ localOverrideToml: override, localOverridePath: "override.toml" });
    expect(err.issues[0]?.source).toBe("override.toml");
    expect(err.issues[0]?.line).toBe(3);

    const handoffOverride = [
      "# header",
      "[workflow.open_issue]",
      'handoff_to = ["missing_node"]',
    ].join("\n");
    const handoffErr = await expectConfigError({ localOverrideToml: handoffOverride, localOverridePath: "override.toml" });
    expect(handoffErr.issues[0]?.source).toBe("override.toml");
    expect(handoffErr.issues[0]?.line).toBe(3);
  });
});

describe("orchestration merge overrides, hints, and path errors", () => {
  it("supports remove = true, env overrides, machine hints, and directory override errors", async () => {
    const override = [
      "[roles.reviewer]",
      "remove = true",
      "[workflow.review]",
      'owner_role = "verifier"',
    ].join("\n");
    const removed = await loadOrchestrationConfig({
      localOverrideToml: override,
      env: { ORCA_ROLE_WORKER_MODEL: "gemini-4-neon-high" },
    });
    expect(removed.roles.some((role) => role.id === "reviewer")).toBe(false);
    expect(removed.roles.find((role) => role.id === "worker")?.model).toBe("gemini-4-neon-high");

    const badFormat = await expectConfigError({
      localOverrideToml: '[roles.worker]\nmachine = "bad machine!"\n',
      localOverridePath: "override.toml",
    });
    expect(badFormat.issues[0]?.hint).not.toMatch(/can_spawn_children/iu);

    const pinned = await expectConfigError({
      localOverrideToml: '[roles.dispatcher]\nmachine = "build-box"\n',
      localOverridePath: "override.toml",
    });
    expect(pinned.issues[0]?.hint).toMatch(/m1/iu);

    const dir = mkdtempSync(join(tmpdir(), "orca-orch-dir-"));
    tempDirs.push(dir);
    const dirErr = await expectConfigError({ localOverridePath: dir });
    expect(dirErr.issues[0]?.message).toMatch(/directory/iu);
  });

  it("resolves effective role ids synchronously without loading contract schemas", () => {
    const defaults = resolveEffectiveOrchestrationRoleIds();
    expect(defaults.has("liaison")).toBe(true);
    expect(defaults.has("worker")).toBe(true);
    expect(defaults.has("not-a-role")).toBe(false);

    const custom = resolveEffectiveOrchestrationRoleIds({
      localOverrideToml: "[roles.security_reviewer]\nlayer = 2\n[roles.reviewer]\nremove = true\n",
    });
    expect(custom.has("security_reviewer")).toBe(true);
    expect(custom.has("reviewer")).toBe(false);
  });
});

describe("orchestration [merge] and [projects] overrides", () => {
  it("tracks project merge_method origins, supports remove = true, and updates version hash", async () => {
    const base = await loadOrchestrationConfig();
    const override = [
      "# header",
      '[merge]',
      "poll_interval_seconds = 15",
      '[projects."example/repo"]',
      'merge_method = "squash"',
      '[projects."drop/repo"]',
      "remove = true",
    ].join("\n");
    const loaded = await loadOrchestrationConfig({
      localOverrideToml: override,
      localOverridePath: "override.toml",
    });
    expect(loaded.version).not.toBe(base.version);
    expect(loaded.projectOverrides).toEqual([{ id: "example/repo", mergeMethod: "squash" }]);
    expect(loaded.projectMergeMethodOrigins["example/repo"]).toEqual({
      source: "override.toml",
      line: 5,
      path: "projects.example/repo.merge_method",
    });

    const nonTableErr = await expectConfigError({
      localOverrideToml: 'merge = "invalid"\n',
      localOverridePath: "override.toml",
    });
    expect(nonTableErr.issues[0]).toMatchObject({ source: "override.toml", line: 1, path: "merge" });
  });
});

describe("orchestration dotted assignment keys and range hints", () => {
  it("locates dotted assignment keys and reports concrete [merge] valid ranges in hints", async () => {
    const invalidMerge = await expectConfigError({
      localOverrideToml: "# header\nmerge.poll_interval_seconds = 0\n",
      localOverridePath: "override.toml",
    });
    expect(invalidMerge.issues[0]).toMatchObject({
      source: "override.toml",
      line: 2,
      path: "merge.poll_interval_seconds",
    });
    expect(invalidMerge.issues[0]?.hint).toContain("1..600");

    const invalidWait = await expectConfigError({
      localOverrideToml: "[merge]\ndefault_wait_minutes = 1441\n",
      localOverridePath: "override.toml",
    });
    expect(invalidWait.issues[0]?.hint).toContain("1..1440");

    const invalidProject = await expectConfigError({
      localOverrideToml: '# header\n[projects]\n"example/repo".merge_method = "fast-forward"\n',
      localOverridePath: "override.toml",
    });
    expect(invalidProject.issues[0]).toMatchObject({
      source: "override.toml",
      line: 3,
      path: "projects.example/repo.merge_method",
    });

    const validDotted = await loadOrchestrationConfig({
      localOverrideToml: '# header\n[projects]\n"example/repo".merge_method = "squash"\n',
      localOverridePath: "override.toml",
    });
    expect(validDotted.projectMergeMethodOrigins["example/repo"]).toEqual({
      source: "override.toml",
      line: 3,
      path: "projects.example/repo.merge_method",
    });

    const unicodeKey = await loadOrchestrationConfig({
      localOverrideToml: '[projects]\n"\\u0065xample/repo".merge_method = "merge"\n',
      localOverridePath: "override.toml",
    });
    expect(unicodeKey.projectMergeMethodOrigins["example/repo"]).toEqual({
      source: "override.toml",
      line: 2,
      path: "projects.example/repo.merge_method",
    });
  });
});

describe("quoted [main_ahead] table header line tracking (#1028 review)", () => {
  it.each([
    {
      label: 'missing repo_dir in [main_ahead."org/repo"]',
      lines: ["# header", '[main_ahead."org/repo"]', 'deployed_dir = "/srv/deploy/repo"'],
      line: 2,
      path: "main_ahead.org/repo.repo_dir",
    },
    {
      label: 'empty repo_dir in [main_ahead."org/repo"]',
      lines: ["# header", "", '[main_ahead."org/repo"]', 'repo_dir = ""', 'deployed_dir = "/srv/deploy/repo"'],
      line: 4,
      path: "main_ahead.org/repo.repo_dir",
    },
    {
      label: 'invalid branch in [main_ahead."a.b"] with comment',
      lines: ["# header", '[main_ahead."a.b"] # comment', 'repo_dir = "/srv/repos/ab"', 'deployed_dir = "/srv/deploy/ab"', 'branch = "bad branch"'],
      line: 5,
      path: "main_ahead.a.b.branch",
    },
    {
      label: "missing deployed_dir in single-quoted [main_ahead.'a.b']",
      lines: ["# header", "[main_ahead.'a.b']", 'repo_dir = "/srv/repos/ab"'],
      line: 2,
      path: "main_ahead.a.b.deployed_dir",
    },
  ])("reports exact source, line, and path for $label", async ({ lines, line, path }) => {
    const err = await expectConfigError({ localOverrideToml: lines.join("\n"), localOverridePath: "override.toml" });
    expect(err.issues[0]).toMatchObject({ source: "override.toml", line, path });
  });
});

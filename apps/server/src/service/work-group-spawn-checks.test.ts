import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  type RepoAllowedMergeMethods,
  type WorkGroupRosterDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { WiringCore } from "../testing/work-groups-910-core-test-fixture.ts";
import { runSpawnPreChecks, type RunSpawnPreChecksParams } from "./work-group-spawn-checks.ts";

const REPO_SLUG = "example/repo";
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const ONLY_REBASE: RepoAllowedMergeMethods = {
  allowRebaseMerge: true,
  allowSquashMerge: false,
  allowMergeCommit: false,
};
const REBASE_AND_SQUASH: RepoAllowedMergeMethods = {
  allowRebaseMerge: true,
  allowSquashMerge: true,
  allowMergeCommit: false,
};
const SQUASH_OVERRIDE_TOML = [
  "# local orchestration override",
  '[projects."example/repo"]',
  'merge_method = "squash"',
  "",
].join("\n");

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const DEFAULT_MERGE_NODE: WorkflowNode = {
  id: "merge",
  order: 8,
  ownerRole: "lead",
  inputs: [],
  outputs: [],
  handoffTo: [],
  checks: ["merge_method_allowed"],
};

async function buildBaseParams(overrideToml?: string): Promise<RunSpawnPreChecksParams> {
  const root = mkdtempSync(join(tmpdir(), "orca-1017-spawn-"));
  const core = new FakeWorkGroupCore(join(root, "work"));
  const wiring = new WiringCore(core);
  cleanups.push(() => {
    core.detach();
    rmSync(root, { recursive: true, force: true });
  });
  const config = await loadOrchestrationConfig(
    overrideToml === undefined ? undefined : { localOverrideToml: overrideToml },
  );
  const role = config.roles.find((entry) => entry.id === "lead");
  const program = config.aiPrograms.find((entry) => entry.id === role?.aiProgram);
  const mergeNode = config.workflow.find((node) => node.id === "merge") ?? DEFAULT_MERGE_NODE;
  if (role === undefined || program === undefined) {
    throw new Error("default orchestration tables missing lead role or program");
  }
  const roster: WorkGroupRosterDoc = {
    groupId: "wg-1017-a1b2c3",
    projectId: PROJECT_ID,
    issueNumber: 1017,
    issueQueue: [],
    completedIssues: [],
    leadTerminalId: "m1:t1",
    createdAt: "2026-12-20T00:00:00.000Z",
    configVersion: config.version,
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
  return {
    herdrClient: wiring.client,
    validated: {
      role,
      program,
      target: { isLocal: true, machineCode: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, hcMachineId: "hub-core-id" },
    },
    mergedRoster: roster,
    terminals: [],
    roles: config.roles,
    aiPrograms: config.aiPrograms,
    machineCtx: { byCode: new Map(), byName: new Map() },
    workflowNode: mergeNode,
    repoSlug: REPO_SLUG,
    projectId: PROJECT_ID,
    projectOverrides: config.projectOverrides,
    projectMergeMethodOrigins: config.projectMergeMethodOrigins,
  };
}

describe("runSpawnPreChecks merge_method_allowed gate (fail-closed)", () => {
  it("refuses spawn when merge node declares merge_method_allowed and repoAllowedMergeMethods is missing", async () => {
    const params = await buildBaseParams();
    const res = await runSpawnPreChecks(params);
    expect(res).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
      field: "workflowNode",
    });
    const message = !res.ok && res.code === "INVALID_INPUT" ? (res.message ?? "") : "";
    expect(message).toContain("merge_method_allowed");
    expect(message).toContain("repoAllowedMergeMethods");
  });

  it("refuses spawn when local merge_method override is disallowed by the repository and reports source:line and allowed list", async () => {
    const base = await buildBaseParams(SQUASH_OVERRIDE_TOML);
    const res = await runSpawnPreChecks({
      ...base,
      repoAllowedMergeMethods: ONLY_REBASE,
    });
    expect(res).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
      field: "workflowNode",
    });
    const message = !res.ok && res.code === "INVALID_INPUT" ? (res.message ?? "") : "";
    expect(message).toContain("orchestration.toml:3");
    expect(message).toContain("rebase");
  });

  it("passes when repoAllowedMergeMethods allows the overridden merge method", async () => {
    const base = await buildBaseParams(SQUASH_OVERRIDE_TOML);
    const res = await runSpawnPreChecks({
      ...base,
      repoAllowedMergeMethods: REBASE_AND_SQUASH,
    });
    expect(res.ok).toBe(true);
  });
});

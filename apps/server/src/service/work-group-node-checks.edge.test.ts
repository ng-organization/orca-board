import { LOCAL_MACHINE_CODE, type SpawnWorkGroupInput, type WorkflowNode } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import {
  checkPretestsUnchanged,
  resolveSpawnWorkflowNode,
  runPretestsWorkflowGate,
} from "./work-group-node-checks.ts";

function makeNode(id: string, checks: readonly string[]): WorkflowNode {
  return {
    id,
    order: 1,
    ownerRole: "verifier",
    inputs: [],
    outputs: [],
    handoffTo: [],
    checks: [...checks],
  };
}

function baseSpawnInput(overrides: Partial<SpawnWorkGroupInput> = {}): SpawnWorkGroupInput {
  return {
    groupId: "wg-782-a1b2c3",
    role: "verifier",
    ...overrides,
  };
}

it("sets onLocalCore=true when checking pretests on master machine m1", async () => {
  const seen: RemoteExecParams[] = [];
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const blob = "c".repeat(40);
  const res = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          seen.push(params);
          const cmd = params.argv[3];
          if (cmd === "rev-parse") {
            const out = (params.argv[6] ?? "").startsWith(shaA) ? `${shaA}\n` : `${shaB}\n`;
            return Promise.resolve(fakeHcExecResult({ stdout: out }));
          }
          if (cmd === "diff-tree") {
            return Promise.resolve(
              fakeHcExecResult({
                stdout: `:000000 100644 ${"0".repeat(40)} ${blob} A\0apps/a.test.ts\0`,
              }),
            );
          }
          return Promise.resolve(
            fakeHcExecResult({ stdout: `100644 blob ${blob}\tapps/a.test.ts\0` }),
          );
        },
      },
    },
    {
      machine: LOCAL_MACHINE_CODE,
      repoPath: "/tmp/repo",
      pretestsCommit: shaA,
      headCommit: shaB,
    },
  );
  expect(res).toEqual({ ok: true });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((p) => p.onLocalCore === true && p.machineName === LOCAL_MACHINE_CODE)).toBe(true);
});

it("rejects option-like commit refs, NUL bytes, timeouts, and file-to-tree replacements", async () => {
  let called = false;
  const noopClient = {
    execOnMachine: () => {
      called = true;
      return Promise.resolve(fakeHcExecResult({ stdout: "" }));
    },
  };
  const dashRef = await checkPretestsUnchanged(
    { client: noopClient },
    { machine: "box2", repoPath: "/repo", pretestsCommit: "--all", headCommit: "HEAD" },
  );
  expect(dashRef.ok).toBe(false);
  expect(called).toBe(false);

  const nulPath = await checkPretestsUnchanged(
    { client: noopClient },
    { machine: "box2", repoPath: "/repo\0bad", pretestsCommit: "HEAD", headCommit: "HEAD" },
  );
  expect(nulPath.ok).toBe(false);

  const timedOut = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: null, timedOut: true })),
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: "HEAD", headCommit: "HEAD" },
  );
  expect(timedOut).toMatchObject({ ok: false, reason: "git_timeout" });

  const sha = "d".repeat(40);
  const treeReplaced = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const cmd = params.argv[3];
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${sha}\n` }));
          if (cmd === "diff-tree") {
            return Promise.resolve(
              fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${sha} A\0apps/t.test.ts\0` }),
            );
          }
          return Promise.resolve(fakeHcExecResult({ stdout: `040000 tree ${sha}\tapps/t.test.ts\0` }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: sha, headCommit: sha },
  );
  expect(treeReplaced).toMatchObject({ ok: false, reason: "pretests_modified" });
  expect(JSON.stringify(treeReplaced)).toContain("apps/t.test.ts");
});

it("rejects unknown workflow checks and blank pretests parameters in resolveSpawnWorkflowNode and runPretestsWorkflowGate", async () => {
  const unsupported = resolveSpawnWorkflowNode(
    [makeNode("custom_gate", ["unknown_check_id"])],
    baseSpawnInput({ workflowNode: "custom_gate" }),
  );
  expect(unsupported).toMatchObject({
    ok: false,
    code: "INVALID_INPUT",
    field: "workflowNode",
  });

  const blankPretests = resolveSpawnWorkflowNode(
    [makeNode("judge", ["pretests_unchanged"])],
    baseSpawnInput({
      workflowNode: "judge",
      pretests: { repoPath: "/repo", pretestsCommit: "   ", headCommit: "HEAD" },
    }),
  );
  expect(blankPretests).toMatchObject({
    ok: false,
    code: "INVALID_INPUT",
    field: "pretests",
  });

  const missingGate = await runPretestsWorkflowGate(
    { execOnMachine: () => Promise.resolve(fakeHcExecResult({})) },
    "box2",
    makeNode("judge", ["pretests_unchanged"]),
    undefined,
  );
  expect(missingGate).toMatchObject({
    ok: false,
    code: "INVALID_INPUT",
    field: "pretests",
  });
});

it("uses two-tree diff-tree when first parent exists", async () => {
  const sha = "a".repeat(40);
  const parent = "b".repeat(40);
  const blob = "c".repeat(40);
  const seenParentDiff: (readonly string[])[] = [];
  const withParent = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const cmd = params.argv[3];
          if (cmd === "rev-parse") {
            const ref = params.argv[6] ?? "";
            return Promise.resolve(fakeHcExecResult({ stdout: `${ref.endsWith("^1") ? parent : sha}\n` }));
          }
          if (cmd === "diff-tree") {
            seenParentDiff.push(params.argv.slice(3));
            return Promise.resolve(fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${blob} A\0a.test.ts\0` }));
          }
          return Promise.resolve(fakeHcExecResult({ stdout: `100644 blob ${blob}\ta.test.ts\0` }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: sha, headCommit: sha },
  );
  expect(withParent).toEqual({ ok: true });
  expect(seenParentDiff).toEqual([["diff-tree", "-r", "--no-commit-id", "--no-renames", "--diff-filter=AMT", "-z", parent, sha]]);
});

it("uses --root diff-tree for root commits and fails on rev-parse^1 errors", async () => {
  const sha = "a".repeat(40);
  const blob = "c".repeat(40);
  const seenRootDiff: (readonly string[])[] = [];
  const rootCommit = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const cmd = params.argv[3];
          if (cmd === "rev-parse") {
            if ((params.argv[6] ?? "").endsWith("^1")) {
              return Promise.resolve(fakeHcExecResult({ code: 1, stdout: "", stderr: "" }));
            }
            return Promise.resolve(fakeHcExecResult({ stdout: `${sha}\n` }));
          }
          if (cmd === "diff-tree") {
            seenRootDiff.push(params.argv.slice(3));
            return Promise.resolve(fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${blob} A\0a.test.ts\0` }));
          }
          return Promise.resolve(fakeHcExecResult({ stdout: `100644 blob ${blob}\ta.test.ts\0` }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: sha, headCommit: sha },
  );
  expect(rootCommit).toEqual({ ok: true });
  expect(seenRootDiff).toEqual([["diff-tree", "--root", "-r", "--no-commit-id", "--no-renames", "--diff-filter=AMT", "-z", sha]]);

  const parentErr = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const cmd = params.argv[3];
          if (cmd === "rev-parse" && (params.argv[6] ?? "").endsWith("^1")) {
            return Promise.resolve(fakeHcExecResult({ code: 128, stdout: "", stderr: "fatal: corrupt object" }));
          }
          return Promise.resolve(fakeHcExecResult({ stdout: `${sha}\n` }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: sha, headCommit: sha },
  );
  expect(parentErr).toMatchObject({ ok: false, reason: "git_command_failed" });
});

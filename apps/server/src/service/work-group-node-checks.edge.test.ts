import { LOCAL_MACHINE_CODE, type SpawnWorkGroupInput, type WorkflowNode } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import {
  checkMergeMethodAllowed,
  checkPretestsUnchanged,
  resolveSpawnWorkflowNode,
  runPretestsWorkflowGate,
} from "./work-group-node-checks.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TREE_SHA = "e".repeat(40);
const BLOB_SHA = "c".repeat(40);

function gitSubcommand(params: RemoteExecParams): { readonly idx: number; readonly cmd: string } {
  const idx = params.argv.indexOf("-C");
  return { idx: idx >= 0 ? idx + 2 : -1, cmd: idx >= 0 ? (params.argv[idx + 2] ?? "") : "" };
}

function makeCommitObject(parentSha?: string, body = "test commit"): string {
  const lines = [`tree ${TREE_SHA}`];
  if (parentSha !== undefined) lines.push(`parent ${parentSha}`);
  lines.push("author a <a@example.invalid> 1 +0000", "committer a <a@example.invalid> 1 +0000", "", body);
  return `${lines.join("\n")}\n`;
}

function makeNode(id: string, checks: readonly string[]): WorkflowNode {
  return { id, order: 1, ownerRole: "verifier", inputs: [], outputs: [], handoffTo: [], checks: [...checks] };
}

function baseSpawnInput(overrides: Partial<SpawnWorkGroupInput> = {}): SpawnWorkGroupInput {
  return { groupId: "wg-782-a1b2c3", role: "verifier", ...overrides };
}

it("passes --no-replace-objects on all git commands, --literal-pathspecs and --full-tree on ls-tree, and onLocalCore=true for m1", async () => {
  const seen: RemoteExecParams[] = [];
  const res = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          seen.push(params);
          const { cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") {
            return Promise.resolve(fakeHcExecResult({ stdout: `${(params.argv.at(-1) ?? "").startsWith(SHA_A) ? SHA_A : SHA_B}\n` }));
          }
          if (cmd === "cat-file") {
            return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject(SHA_B) }));
          }
          if (cmd === "diff-tree") {
            return Promise.resolve(fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${BLOB_SHA} A\0apps/a.test.ts\0` }));
          }
          return Promise.resolve(fakeHcExecResult({ stdout: `100644 blob ${BLOB_SHA}\tapps/a.test.ts\0` }));
        },
      },
    },
    { machine: LOCAL_MACHINE_CODE, repoPath: "/tmp/repo", pretestsCommit: SHA_A, headCommit: SHA_B },
  );
  expect(res).toEqual({ ok: true });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((p) => p.onLocalCore === true && p.machineName === LOCAL_MACHINE_CODE)).toBe(true);
  expect(seen.every((p) => p.argv[0] === "git" && p.argv.includes("--no-replace-objects"))).toBe(true);
  const lsTreeCall = seen.find((p) => gitSubcommand(p).cmd === "ls-tree");
  expect(lsTreeCall?.argv.slice(0, 3)).toEqual(["git", "--no-replace-objects", "--literal-pathspecs"]);
  expect(lsTreeCall?.argv).toContain("--full-tree");
  expect(seen.some((p) => gitSubcommand(p).cmd === "cat-file")).toBe(true);
});

it("rejects option-like refs, NUL bytes, timeouts, and truncated stdout on any git command", async () => {
  let called = false;
  const noopClient = { execOnMachine: () => { called = true; return Promise.resolve(fakeHcExecResult({ stdout: "" })); } };
  expect((await checkPretestsUnchanged({ client: noopClient }, { machine: "box2", repoPath: "/repo", pretestsCommit: "--all", headCommit: "HEAD" })).ok).toBe(false);
  expect(called).toBe(false);
  expect((await checkPretestsUnchanged({ client: noopClient }, { machine: "box2", repoPath: "/repo\0bad", pretestsCommit: "HEAD", headCommit: "HEAD" })).ok).toBe(false);
  expect(await checkPretestsUnchanged({ client: { execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: null, timedOut: true })) } }, { machine: "box2", repoPath: "/repo", pretestsCommit: "HEAD", headCommit: "HEAD" })).toMatchObject({ ok: false, reason: "git_timeout" });

  for (const targetCmd of ["rev-parse", "cat-file", "diff-tree", "ls-tree"] as const) {
    const truncated = await checkPretestsUnchanged(
      {
        client: {
          execOnMachine: (params) => {
            const { cmd } = gitSubcommand(params);
            if (cmd === targetCmd) return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n`, truncated: true }));
            if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
            if (cmd === "cat-file") return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject(SHA_B) }));
            if (cmd === "diff-tree") return Promise.resolve(fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${BLOB_SHA} A\0a.test.ts\0` }));
            return Promise.resolve(fakeHcExecResult({ stdout: `100644 blob ${BLOB_SHA}\ta.test.ts\0` }));
          },
        },
      },
      { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
    );
    expect(truncated, `truncated ${targetCmd}`).toMatchObject({ ok: false, reason: "git_output_truncated" });
  }
});

it("rejects file-to-tree, file-to-symlink, and file-to-executable replacements with the same SHA", async () => {
  const cases = [
    { label: "tree", lsLine: `040000 tree ${BLOB_SHA}\tapps/t.test.ts\0` },
    { label: "symlink", lsLine: `120000 blob ${BLOB_SHA}\tapps/t.test.ts\0` },
    { label: "executable", lsLine: `100755 blob ${BLOB_SHA}\tapps/t.test.ts\0` },
  ];
  for (const entry of cases) {
    const res = await checkPretestsUnchanged(
      {
        client: {
          execOnMachine: (params) => {
            const { cmd } = gitSubcommand(params);
            if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
            if (cmd === "cat-file") return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject(SHA_B) }));
            if (cmd === "diff-tree") {
              return Promise.resolve(fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${BLOB_SHA} A\0apps/t.test.ts\0` }));
            }
            return Promise.resolve(fakeHcExecResult({ stdout: entry.lsLine }));
          },
        },
      },
      { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
    );
    expect(res, entry.label).toMatchObject({ ok: false, reason: "pretests_modified" });
    expect(JSON.stringify(res)).toContain("apps/t.test.ts");
  }
});

it("rejects empty diff-tree, malformed odd diff-tree output, and invalid cat-file commit headers", async () => {
  const emptyRes = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const { cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
          if (cmd === "cat-file") return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject(SHA_B) }));
          return Promise.resolve(fakeHcExecResult({ stdout: "" }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
  );
  expect(emptyRes).toMatchObject({ ok: false, reason: "pretests_empty" });

  const malformedDiff = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const { cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
          if (cmd === "cat-file") return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject(SHA_B) }));
          return Promise.resolve(fakeHcExecResult({ stdout: `:000000 100644 ${"0".repeat(40)} ${BLOB_SHA} A\0` }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
  );
  expect(malformedDiff).toMatchObject({ ok: false, reason: "diff_tree_parse_failed" });

  const badCommit = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const { cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
          return Promise.resolve(fakeHcExecResult({ stdout: "not a commit header\n\nbody\n" }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
  );
  expect(badCommit).toMatchObject({ ok: false, reason: "commit_parse_failed" });
});

it("uses ls-tree -r instead of diff-tree --root for root commits even when commit body contains parent line", async () => {
  const seenRootCalls: (readonly string[])[] = [];
  const seenDiffCalls: (readonly string[])[] = [];
  const rootCommit = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const { idx, cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
          if (cmd === "cat-file") {
            return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject(undefined, `message\nparent ${SHA_B}\n`) }));
          }
          if (cmd === "diff-tree") {
            seenDiffCalls.push(params.argv.slice(idx));
            return Promise.resolve(fakeHcExecResult({ stdout: "" }));
          }
          if (cmd === "ls-tree") seenRootCalls.push(params.argv);
          return Promise.resolve(fakeHcExecResult({ stdout: `100644 blob ${BLOB_SHA}\ta.test.ts\0` }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
  );
  expect(rootCommit).toEqual({ ok: true });
  expect(seenDiffCalls).toEqual([]);
  expect(seenRootCalls[0]).toEqual(["git", "--no-replace-objects", "--literal-pathspecs", "-C", "/repo", "ls-tree", "-r", "--full-tree", "-z", SHA_A]);
  expect(seenRootCalls[1]).toEqual(["git", "--no-replace-objects", "--literal-pathspecs", "-C", "/repo", "ls-tree", "--full-tree", "-z", SHA_A, "--", "a.test.ts"]);

  const truncatedRoot = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const { cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
          if (cmd === "cat-file") return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject() }));
          return Promise.resolve(fakeHcExecResult({ stdout: `100644 blob ${BLOB_SHA}\ta.test.ts\0`, truncated: true }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
  );
  expect(truncatedRoot).toMatchObject({ ok: false, reason: "git_output_truncated" });

  const emptyRoot = await checkPretestsUnchanged(
    {
      client: {
        execOnMachine: (params) => {
          const { cmd } = gitSubcommand(params);
          if (cmd === "rev-parse") return Promise.resolve(fakeHcExecResult({ stdout: `${SHA_A}\n` }));
          if (cmd === "cat-file") return Promise.resolve(fakeHcExecResult({ stdout: makeCommitObject() }));
          return Promise.resolve(fakeHcExecResult({ stdout: "" }));
        },
      },
    },
    { machine: "box2", repoPath: "/repo", pretestsCommit: SHA_A, headCommit: SHA_A },
  );
  expect(emptyRoot).toMatchObject({ ok: false, reason: "pretests_empty" });
});

it("rejects unknown workflow checks and blank pretests parameters in resolveSpawnWorkflowNode and runPretestsWorkflowGate", async () => {
  expect(resolveSpawnWorkflowNode([makeNode("custom_gate", ["unknown_check_id"])], baseSpawnInput({ workflowNode: "custom_gate" }))).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "workflowNode" });
  expect(resolveSpawnWorkflowNode([makeNode("judge", ["pretests_unchanged"])], baseSpawnInput({ workflowNode: "judge", pretests: { repoPath: "/repo", pretestsCommit: "   ", headCommit: "HEAD" } }))).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "pretests" });
  expect(await runPretestsWorkflowGate({ execOnMachine: () => Promise.resolve(fakeHcExecResult({})) }, "box2", makeNode("judge", ["pretests_unchanged"]), undefined)).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "pretests" });
});

it("prefers case-insensitive repoSlug over projectId in checkMergeMethodAllowed and reports missing repoAllowed or origin without line", () => {
  const allAllowed = { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true };
  const rebaseOnly = { allowRebaseMerge: true, allowSquashMerge: false, allowMergeCommit: false };
  const overrides = [
    { id: "example-repo", mergeMethod: "merge" as const },
    { id: "Example/Repo", mergeMethod: "squash" as const },
  ];
  expect(
    checkMergeMethodAllowed({
      repoAllowed: allAllowed,
      repoSlug: "example/repo",
      projectId: "example-repo",
      projectOverrides: overrides,
    }),
  ).toEqual({ ok: true, method: "squash", overridden: true });

  expect(
    checkMergeMethodAllowed({
      repoAllowed: allAllowed,
      repoSlug: "other/repo",
      projectId: "example-repo",
      projectOverrides: overrides,
    }),
  ).toEqual({ ok: true, method: "merge", overridden: true });

  const disallowedNoLine = checkMergeMethodAllowed({
    repoAllowed: rebaseOnly,
    repoSlug: "example/repo",
    projectOverrides: overrides,
    projectMergeMethodOrigins: {
      "Example/Repo": { source: "orchestration.toml", line: null },
    },
  });
  expect(disallowedNoLine).toMatchObject({ ok: false, reason: "merge_method_disallowed" });
  const disallowedMsg = disallowedNoLine.ok ? "" : disallowedNoLine.message;
  expect(disallowedMsg).toContain("orchestration.toml");
  expect(disallowedMsg).toContain("rebase");

  expect(checkMergeMethodAllowed({})).toMatchObject({ ok: false, reason: "missing_repo_allowed" });
});

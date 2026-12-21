import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  HEAD_SHA,
  MERGE_PR,
  MERGE_REMOTE,
  cleanupScriptedGh,
  graphqlReply,
  writeScriptedGh,
} from "./github-merge-fake-gh-test-fixture.ts";
import { createGithubMergeAdapter, evaluateMergePollState } from "./github-merge.ts";

afterEach(cleanupScriptedGh);

function makeSleeper(): { sleeps: number[]; sleep: (ms: number) => Promise<void> } {
  const sleeps: number[] = [];
  return {
    sleeps,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
}

describe("github-merge deterministic errors and remote guard", () => {
  it.each([
    { label: "401 unauthorized", reply: { exitCode: 4, stderr: "HTTP 401: Bad credentials\n" }, kind: "not_logged_in" },
    { label: "403 forbidden", reply: { exitCode: 1, stderr: "HTTP 403: Resource not accessible by integration\n" }, kind: "no_access" },
    { label: "404 not found", reply: { exitCode: 1, stderr: "HTTP 404: Not Found\n" }, kind: "not_found" },
  ] as const)("does not retry deterministic error: $label", async ({ reply, kind }) => {
    const gh = writeScriptedGh({ graphql: [reply] });
    const { sleeps, sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const inspected = await adapter.inspectPullRequestMergeState({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 5, retryBackoffSeconds: 2 });
    expect(inspected).toMatchObject({ ok: false, kind, attempts: 1 });
    expect(gh.graphqlCalls()).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("rejects non-GitHub remotes without spawning gh", async () => {
    const gh = writeScriptedGh({ graphql: [graphqlReply({ rollupState: "SUCCESS" })] });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const result = await adapter.inspectPullRequestMergeState({ remote: "gitlab.com/acme/widgets", pr: MERGE_PR, retryAttempts: 3, retryBackoffSeconds: 1 });
    expect(result).toMatchObject({ ok: false, kind: "not_on_github", attempts: 0 });
    expect(gh.graphqlCalls()).toEqual([]);
  });
});

describe("github-merge rollup fallback and merge guards", () => {
  it("falls back to gh pr checks when statusCheckRollup is missing on an ejected OPEN PR", async () => {
    const gh = writeScriptedGh({
      graphql: [graphqlReply({ rollupState: null })],
      checks: [
        {
          exitCode: 1,
          stdout: JSON.stringify([
            { name: "lint", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/lint" },
            { name: "e2e", state: "CANCELLED", bucket: "cancel", link: "https://ci.example.test/e2e" },
          ]),
        },
      ],
    });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const inspected = await adapter.inspectPullRequestMergeState({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 2, retryBackoffSeconds: 1 });
    expect(inspected).toMatchObject({ ok: true, rollupMissing: true });
    expect(evaluateMergePollState(inspected)).toMatchObject({
      verdict: "ejected",
      failedChecks: [{ name: "lint", conclusion: "FAILURE", url: "https://ci.example.test/lint" }],
    });
  });

  it("returns merged directly without calling gh pr merge when PR is already MERGED", async () => {
    const gh = writeScriptedGh({ graphql: [graphqlReply({ state: "MERGED", rollupState: "SUCCESS" })] });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const result = await adapter.executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 2, retryBackoffSeconds: 1 });
    expect(result).toMatchObject({ ok: true, outcome: "merged", headRefOid: HEAD_SHA });
    expect(gh.mergeCalls()).toEqual([]);
  });

  it("returns method_not_allowed when requested strategy is forbidden by repo settings", async () => {
    const baseReply = graphqlReply({ requiresMergeQueue: false, rollupState: "SUCCESS" });
    const ReplySchema = z.object({ data: z.object({ repository: z.record(z.string(), z.unknown()) }) });
    const payload = parseJson(baseReply.stdout ?? "{}", ReplySchema);
    const updated = { data: { repository: { ...payload.data.repository, allowRebaseMerge: false, allowMergeCommit: false } } };
    const gh = writeScriptedGh({ graphql: [{ exitCode: 0, stdout: JSON.stringify(updated) }] });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const result = await adapter.executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, mergeMethod: "rebase" });
    expect(result).toMatchObject({ ok: false, outcome: "method_not_allowed" });
    expect(gh.mergeCalls()).toEqual([]);
  });
});

import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { isProcessAlive } from "../testing/host-process-inspection-test-fixture.ts";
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
});

describe("github-merge closed PR and strategy rules", () => {
  it("returns failed without calling gh pr merge when PR is CLOSED", async () => {
    const gh = writeScriptedGh({ graphql: [graphqlReply({ state: "CLOSED", rollupState: "SUCCESS" })] });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const result = await adapter.executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 2, retryBackoffSeconds: 1 });
    expect(result).toMatchObject({ ok: false, outcome: "failed", headRefOid: HEAD_SHA });
    expect(gh.mergeCalls()).toEqual([]);
  });

  it("uses non-queue merge strategy when only repository.mergeQueue is set", async () => {
    const baseReply = graphqlReply({ requiresMergeQueue: false, rollupState: "SUCCESS" });
    const ReplySchema = z.object({ data: z.object({ repository: z.record(z.string(), z.unknown()) }) });
    const payload = parseJson(baseReply.stdout ?? "{}", ReplySchema);
    const updated = { data: { repository: { ...payload.data.repository, mergeQueue: { id: "MQ_DEFAULT_ONLY" } } } };
    const gh = writeScriptedGh({ graphql: [{ exitCode: 0, stdout: JSON.stringify(updated) }] });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const result = await adapter.executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, mergeMethod: "rebase" });
    expect(result).toMatchObject({ ok: true, outcome: "merged", usedMergeQueue: false, mergeMethod: "rebase" });
    expect(gh.mergeCalls()[0]).toContain("--rebase");
  });

  it("returns method_not_allowed when requested strategy is forbidden by repo settings", async () => {
    const baseReply = graphqlReply({ requiresMergeQueue: false, rollupState: "SUCCESS" });
    const ReplySchema = z.object({ data: z.object({ repository: z.record(z.string(), z.unknown()) }) });
    const payload = parseJson(baseReply.stdout ?? "{}", ReplySchema);
    const updated = { data: { repository: { ...payload.data.repository, rebaseMergeAllowed: false, mergeCommitAllowed: false } } };
    const gh = writeScriptedGh({ graphql: [{ exitCode: 0, stdout: JSON.stringify(updated) }] });
    const { sleep } = makeSleeper();
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep });
    const result = await adapter.executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, mergeMethod: "rebase" });
    expect(result).toMatchObject({ ok: false, outcome: "method_not_allowed" });
    expect(gh.mergeCalls()).toEqual([]);
  });
});

function sendSigkillQuietly(target: number): void {
  try {
    process.kill(target, "SIGKILL");
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code !== "ESRCH" && code !== "EPERM") throw err;
  }
}

function cleanupPids(pids: readonly number[]): void {
  for (const pid of pids) {
    sendSigkillQuietly(-pid);
    sendSigkillQuietly(pid);
  }
}

describe("github-merge timeout escalation", () => {
  it("escalates SIGTERM to SIGKILL for the spawned process group on timeout", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-merge-timeout-")));
    const fakeGh = join(root, "gh");
    const pidFile = join(root, "child.pid");
    let pids: number[] = [];
    try {
      const script = [
        `#!${process.execPath}`,
        `const fs = require("node:fs");`,
        `const { spawn } = require("node:child_process");`,
        `process.on("SIGTERM", () => {});`,
        `const sub = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "inherit" });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n" + String(sub.pid), "utf8");`,
        `setInterval(() => {}, 1000);`,
      ].join("\n");
      writeFileSync(fakeGh, script, { encoding: "utf8", mode: 0o755 });
      chmodSync(fakeGh, 0o755);

      const { sleep } = makeSleeper();
      const adapter = createGithubMergeAdapter({ ghCommand: fakeGh, timeoutMs: 400, sleep });
      const startedAt = Date.now();
      const result = await adapter.inspectPullRequestMergeState({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1 });
      const elapsedMs = Date.now() - startedAt;

      expect(result).toMatchObject({ ok: false, kind: "transient_unavailable", attempts: 1 });
      expect(elapsedMs).toBeLessThan(3_000);
      pids = readFileSync(pidFile, "utf8").split("\n").map((line) => Number(line)).filter((pid) => Number.isInteger(pid) && pid > 0);
      expect(pids).toHaveLength(2);
      for (const pid of pids) {
        expect(isProcessAlive(pid)).toBe(false);
      }
    } finally {
      cleanupPids(pids);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

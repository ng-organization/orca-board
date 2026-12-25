// 带等待的 merge 遇到问题马上返回；查不到冲突状态要写明；分清「被踢出队列」和「没进队」。
import { execFile } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BASE_SHA, HEAD_SHA, MERGE_PR, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { PR, prState, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import { bootMergeGroup, entriesOfKind, mergeOutput, mergeRequest, mergeTasks } from "./work-group-merge-test-fixture.ts";
import { LEAD, SETTLE, runCleanups } from "./work-groups-805-test-fixture.ts";

const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  await runMergeCleanups();
  await runCleanups();
});

const CONFLICT = prState({ requiresMergeQueue: true, autoMergeEnabled: true, rollupState: "PENDING", mergeable: "CONFLICTING" });
const NOT_COMPUTED = prState({ requiresMergeQueue: true, autoMergeEnabled: true, rollupState: "PENDING", mergeable: "UNKNOWN" });
const DROPPED = prState({ requiresMergeQueue: true, rollupState: "PENDING", mergeable: "CONFLICTING" });

function thinMerge(server: RunningServer, groupId: string): Promise<{ readonly code: number; readonly output: string }> {
  const dir = mkdtempSync(join(tmpdir(), "orca-merge-thin-"));
  scratch.push(dir);
  const script = join(dir, "orca");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: server.ownerToken, backendUrl: `${server.baseUrl}/api` }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: `${server.baseUrl}/api`, ORCA_WORK_GROUP_ID: groupId };
  const args = [script, "work-group", "merge", "--group-id", groupId, "--pr", String(MERGE_PR)];
  return new Promise((done) => {
    execFile(process.execPath, args, { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` });
    });
  });
}

it("a waiting merge returns with the reason, again on the next call, and the command line says so", async () => {
  const { h, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queuePending], afterMerge: [CONFLICT] });
  for (const label of ["first call", "second call"]) {
    const res = await mergeRequest(server, groupId);
    expect(mergeOutput(res, label).status).toBe("waiting");
    expect(res.text, label).toContain('"reasons":["conflict"]');
  }
  const cli = await thinMerge(server, groupId);
  expect(cli.code, cli.output).not.toBe(0);
  expect(cli.output).toContain("Merge conflict");
  expect(h.core.sendsTo(LEAD)).toHaveLength(1);
});

it("a conflict status that stays unknown wakes nobody and is written into the task and the command output", async () => {
  const toml = "[merge]\npoll_interval_seconds = 1\ngithub_retry_attempts = 2\ngithub_retry_backoff_seconds = 1\n";
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queuePending], afterMerge: [NOT_COMPUTED] }, toml);
  mergeOutput(await mergeRequest(server, groupId, { wait: false }), "enqueue");
  await vi.waitFor(() => { expect(mergeTasks(h, groupId)[0]?.["conflictStatusUnavailable"]).toBe(true); }, SETTLE);
  expect(h.core.sendsTo(LEAD)).toEqual([]);
  const again = await mergeRequest(server, groupId, { wait: false });
  expect(again.text).toContain("conflict status unavailable");

  github.replan({ beforeMerge: [NOT_COMPUTED], afterMerge: [CONFLICT] });
  await vi.waitFor(() => { expect(mergeTasks(h, groupId)[0]?.["conflictStatusUnavailable"]).toBe(false); }, SETTLE);
});

it("a refused resend of a new head keeps the earlier task watched", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
  mergeOutput(await mergeRequest(server, groupId, { wait: false }), "enqueue");
  const armed = { requiresMergeQueue: true, autoMergeEnabled: true, rollupState: "PENDING", headRefOid: STALE_SHA, queueMergeMethod: "REBASE" } as const;
  const merged = [{ oid: STALE_SHA, parents: [HEAD_SHA, BASE_SHA] }];
  github.replan({ beforeMerge: [PR.queuePending], afterMerge: [prState({ ...armed, commits: merged })] });
  const refused = await mergeRequest(server, groupId, { wait: false });
  expect(refused.status, refused.text).toBe(400);
  expect(mergeTasks(h, groupId).map((task) => task["status"])).toEqual(["waiting"]);

  github.replan({ beforeMerge: [PR.queuePending], afterMerge: [prState({ ...armed, commits: merged, mergeable: "CONFLICTING" })] });
  await vi.waitFor(() => { expect(h.core.sendsTo(LEAD)).toHaveLength(1); }, SETTLE);
});

it.each([
  { label: "seen in the queue", states: [PR.inQueue, DROPPED], text: "ejected from merge queue with a merge conflict" },
  { label: "never seen in the queue", states: [PR.autoMergePending, DROPPED], text: "never entered the merge queue with a merge conflict" },
])("leaving: $label", async ({ states, text }) => {
  const { h, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queuePending], afterMerge: states });
  expect(mergeOutput(await mergeRequest(server, groupId), "merge").status).toBe("ejected");
  await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "stuck")).toHaveLength(1); }, SETTLE);
  expect(JSON.stringify(entriesOfKind(h, groupId, "stuck"))).toContain(text);
});

// 轻量命令 `orca work-group merge`（子进程）对真后台：走得通时退出 0，后台拒合和被踢出时退出非 0。
// 合并判断在 work-group-merge.flow.integration.test.ts 测全；--no-wait 和 waiting 的退出码在
// service/work-group-thin-cli-merge.integration.test.ts。
import { execFile } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HEAD_SHA, MERGE_PR, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { PR, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import { bootMergeGroup, expectDoneEntry, expectStuckEntry } from "./work-group-merge-test-fixture.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";

const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  await runMergeCleanups();
  await runCleanups();
});

interface ThinRun {
  readonly code: number;
  readonly output: string;
}

function thinOrca(server: RunningServer, groupId: string): (args: readonly string[]) => Promise<ThinRun> {
  const dir = mkdtempSync(join(tmpdir(), "orca-merge-thin-"));
  scratch.push(dir);
  const script = join(dir, "orca");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: server.ownerToken, backendUrl: `${server.baseUrl}/api` }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: `${server.baseUrl}/api`, ORCA_WORK_GROUP_ID: groupId };
  return (args) => new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` });
    });
  });
}

const PR_FLAG = ["--pr", String(MERGE_PR)] as const;

it("轻量命令入队并等到合入：打印 merged、退出 0，oin- 写 done", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
  const res = await thinOrca(server, groupId)(["work-group", "merge", "--group-id", groupId, ...PR_FLAG, "--wait-minutes", "5"]);
  expect(res.code, res.output).toBe(0);
  expect(res.output).toContain('"merged"');
  expect(github.mergeCalls()).toHaveLength(1);
  await expectDoneEntry(h, groupId);
});

// 两种情形共用一个后台，各包一层软断言：前一种不对或抛错，后一种照跑、各自报。
it("轻量命令没合成时退出非 0：头提交对不上被后台拒合（不调 gh pr merge）；头提交对得上但被踢出（输出带 ejected，oin- 写 stuck）", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.ejected] });
  const run = thinOrca(server, groupId);
  const mergeHead = (head: string): readonly string[] => ["work-group", "merge", "--group-id", groupId, ...PR_FLAG, "--head-commit", head];

  await expect.soft((async () => {
    const staleArgs = mergeHead(STALE_SHA);
    const refused = await run(staleArgs);
    expect.soft(refused.code, refused.output).not.toBe(0);
    expect.soft(refused.output.replaceAll(staleArgs.join(" "), ""), "应是后台因头提交对不上拒合并（不算回显的原参数）").toMatch(/head/iu);
    expect.soft(github.mergeCalls()).toEqual([]);
  })(), "头提交对不上").resolves.toBeUndefined();

  await expect.soft((async () => {
    const ejected = await run(mergeHead(HEAD_SHA));
    expect.soft(ejected.code, ejected.output).not.toBe(0);
    expect.soft(ejected.output).toContain("ejected");
    await expectStuckEntry(h, groupId);
  })(), "被踢出").resolves.toBeUndefined();
});

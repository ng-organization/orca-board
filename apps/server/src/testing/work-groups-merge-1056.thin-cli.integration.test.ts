// #1056 验收测试（#1007 子单 3）标准 5（兼标准 1、2 的退出码）：thin-cli `orca work-group merge` 对真后台跑通。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - buildThinOrcaCliScript() 生成的 thin orca 支持 `work-group merge`：--group-id / --group、--pr、--wait-minutes、
//   --head-commit、--no-wait，转发到 POST /work-groups/{groupId}/merge（body { pr, waitMinutes?, headCommit?, wait? }）。
// - 返回 status merged，或 --no-wait 时 waiting：原样打印 JSON，退出 0；ejected / closed / timed_out：退出非 0；
//   后台拒合并（非 2xx）：退出非 0。
// thin orca 是子进程，凭证文件与 ORCA_API_URL 指向本测试起的真后台；假 GitHub 见 work-groups-merge-1056-test-fixture.ts。
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HEAD_SHA, MERGE_PR, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { createHarness, runCleanups, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";
import {
  PR,
  adapterFor,
  bootMerge,
  createFakeGithub,
  expectDoneEntry,
  expectStuckEntry,
  runMergeCleanups,
  type FakeGithub,
  type GhScript,
} from "./work-groups-merge-1056-test-fixture.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "orca-1056-thin-"));
  scratch.push(dir);
  const script = join(dir, "orca");
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: server.ownerToken, backendUrl: `${server.baseUrl}/api` }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: `${server.baseUrl}/api`, ORCA_WORK_GROUP_ID: groupId };
  return (args) => new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` });
    });
  });
}

async function setup(script: GhScript): Promise<{ readonly h: Harness; readonly github: FakeGithub; readonly run: (args: readonly string[]) => Promise<ThinRun>; readonly groupId: string }> {
  const h = await createHarness();
  const github = createFakeGithub(script);
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  return { h, github, run: thinOrca(server, groupId), groupId };
}

const PR_FLAG = ["--pr", String(MERGE_PR)] as const;

it("标准5：thin-cli `work-group merge --group-id <组> --pr <号> --wait-minutes 5` 入队并等到合入，打印 merged、退出 0，oin- 写 done", async () => {
  const { h, github, run, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
  const res = await run(["work-group", "merge", "--group-id", groupId, ...PR_FLAG, "--wait-minutes", "5"]);
  expect(res.code, res.output).toBe(0);
  expect(res.output).toContain('"merged"');
  expect(github.mergeCalls()).toHaveLength(1);
  await expectDoneEntry(h, groupId);
});

it("标准5：thin-cli `work-group merge --group <组> --pr <号> --no-wait` 入队后立即返回 waiting、退出 0", async () => {
  const { github, run, groupId } = await setup({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
  const res = await run(["work-group", "merge", "--group", groupId, ...PR_FLAG, "--no-wait"]);
  expect(res.code, res.output).toBe(0);
  expect(res.output).toContain('"waiting"');
  expect(github.mergeCalls()).toHaveLength(1);
});

it("标准5：thin-cli `work-group merge --head-commit <当前头>` 真被踢出时退出非 0，输出带 ejected，oin- 写 stuck", async () => {
  const { h, run, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.ejected] });
  const res = await run(["work-group", "merge", "--group-id", groupId, ...PR_FLAG, "--head-commit", HEAD_SHA]);
  expect(res.code, res.output).not.toBe(0);
  expect(res.output).toContain("ejected");
  await expectStuckEntry(h, groupId);
});

it("标准5：thin-cli `work-group merge --head-commit <旧提交>` 头提交对不上时退出非 0，不调 gh pr merge", async () => {
  const { github, run, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.merged] });
  const args = ["work-group", "merge", "--group-id", groupId, ...PR_FLAG, "--head-commit", STALE_SHA];
  const res = await run(args);
  expect(res.code, res.output).not.toBe(0);
  expect(res.output.replaceAll(args.join(" "), ""), "应是后台因头提交对不上拒合并（不算回显的原参数）").toMatch(/head/iu);
  expect(github.mergeCalls()).toEqual([]);
});

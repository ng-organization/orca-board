// 完整命令 `orca work-groups merge`（别名 `orca work-group merge`）对真后台：走得通时退出 0，后台拒合和被踢出时退出非 0。
// 以子进程跑 apps/cli 的 orca 入口（本机冷启动一次要两三秒，放 e2e 档），HOME / ORCA_HOME / ORCA_URL / HC_SESSION / XDG_*
// 全部指到临时目录。合并判断在 work-group-merge.flow.integration.test.ts 测全。
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MERGE_PR, MERGE_PR_URL, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { FAILED_CHECKS, PR, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import { bootMergeGroup, entriesOfKind, expectDoneEntry, expectStuckEntry } from "./work-group-merge-test-fixture.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";

const ORCA_BIN = resolve(import.meta.dirname, "../../../cli/src/bin.ts");
const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  await runMergeCleanups();
  await runCleanups();
});

interface OrcaRun {
  readonly code: number;
  readonly stdout: string;
  readonly output: string;
}

function isolatedEnv(server: RunningServer): Readonly<Record<string, string>> {
  const root = mkdtempSync(join(tmpdir(), "orca-merge-cli-"));
  scratch.push(root);
  const orcaHome = join(root, "orca-home");
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(orcaHome, "config", "owner-credential.json"), `${JSON.stringify({ token: server.ownerToken })}\n`, { mode: 0o600 });
  const xdg = (name: string): string => {
    const dir = join(root, "xdg", name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: orcaHome, ORCA_HOME: orcaHome, ORCA_URL: server.baseUrl,
    HC_SESSION: "orca-merge-cli-isolated", XDG_CONFIG_HOME: xdg("config"), XDG_DATA_HOME: xdg("data"),
    XDG_STATE_HOME: xdg("state"), XDG_CACHE_HOME: xdg("cache"), XDG_RUNTIME_DIR: xdg("runtime"),
  };
}

function runOrca(server: RunningServer, args: readonly string[]): Promise<OrcaRun> {
  const env = isolatedEnv(server);
  return new Promise((done) => {
    execFile(process.execPath, [ORCA_BIN, ...args], { env, cwd: env["HOME"], timeout: 15_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, output: `${stdout}\n${stderr}` });
    });
  });
}

const input = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify({ pr: MERGE_PR, ...fields });

it("`orca work-groups merge` 入队一次并等到合入：打印 merged 与 PR 链接、退出 0，oin- 写入带 PR 链接的 done", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
  const res = await runOrca(server, ["work-groups", "merge", "--input-json", input({ groupId })]);
  expect(res.code, res.output).toBe(0);
  expect(res.stdout).toContain('"merged"');
  expect(res.stdout).toContain(MERGE_PR_URL);
  expect(github.mergeCalls()).toHaveLength(1);
  await expectDoneEntry(h, groupId);
});

// 两种情形共用一个后台，各包一层软断言：前一种不对或抛错，后一种照跑、各自报。
it("没合成时退出非 0：`orca work-group merge` 头提交对不上被后台拒合（不调 gh pr merge、不写 done）；`orca work-groups merge` 被踢出（输出带失败检查名称和链接，oin- 写 stuck）", async () => {
  const { h, github, server, groupId } = await bootMergeGroup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.ejected] });

  await expect.soft((async () => {
    const stale = input({ groupId, headCommit: STALE_SHA });
    const refused = await runOrca(server, ["work-group", "merge", "--input-json", stale]);
    expect.soft(refused.code, refused.output).not.toBe(0);
    expect.soft(refused.output.replaceAll(stale, ""), "应是后台因头提交对不上拒合并（不算回显的原参数）").toMatch(/head/iu);
    expect.soft(github.mergeCalls()).toEqual([]);
    expect.soft(entriesOfKind(h, groupId, "done")).toEqual([]);
  })(), "头提交对不上").resolves.toBeUndefined();

  await expect.soft((async () => {
    const ejected = await runOrca(server, ["work-groups", "merge", "--input-json", input({ groupId })]);
    expect.soft(ejected.code, ejected.output).not.toBe(0);
    expect.soft(ejected.output).toContain("ejected");
    for (const check of FAILED_CHECKS) {
      expect.soft(ejected.output).toContain(check.name);
      expect.soft(ejected.output).toContain(check.url);
    }
    await expectStuckEntry(h, groupId);
  })(), "被踢出").resolves.toBeUndefined();
});

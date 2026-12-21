// #1056 验收测试（#1007 子单 3）标准 1、2、5：完整 `orca work-groups merge`（别名 `orca work-group merge`）命令行对真后台跑通。
// 起真后台（假 herdr-core + 假 GitHub，见 work-groups-merge-1056-test-fixture.ts），再以子进程跑 apps/cli 的 orca 入口
// （本机冷启动一次要两三秒，放 e2e 档）。命令行的 HOME / ORCA_HOME / ORCA_URL / HC_SESSION / XDG_* 全部指到临时目录。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - 契约 workGroups.merge 生成命令 `orca work-groups merge`，DEFAULT_CLI_ALIASES 加 `work-group merge`；入参照契约
//   { groupId, pr, waitMinutes?, headCommit?, wait? }，测试经 --input-json 传。
// - 返回 status merged（或 wait: false 时 waiting）→ 打印 JSON、退出 0；ejected / closed / timed_out → 输出带状态与
//   failedChecks 名称 / 链接、退出非 0；后台拒合并（如头提交对不上）→ 退出非 0。
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MERGE_PR, MERGE_PR_URL, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { createHarness, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  FAILED_CHECKS,
  PR,
  adapterFor,
  bootMerge,
  createFakeGithub,
  entriesOfKind,
  expectDoneEntry,
  expectStuckEntry,
  runMergeCleanups,
  type GhScript,
} from "./work-groups-merge-1056-test-fixture.ts";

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
  const root = mkdtempSync(join(tmpdir(), "orca-1056-cli-"));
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
    HC_SESSION: "orca-1056-cli-isolated", XDG_CONFIG_HOME: xdg("config"), XDG_DATA_HOME: xdg("data"),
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

async function setup(script: GhScript) {
  const h = await createHarness();
  const github = createFakeGithub(script);
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  return { h, github, server, groupId };
}

const input = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify({ pr: MERGE_PR, ...fields });

it("标准1/5：`orca work-groups merge` 检查全绿入队一次，等到合入后打印 merged 与 PR 链接、退出 0，oin- 写入带 PR 链接的 done", async () => {
  const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
  const res = await runOrca(server, ["work-groups", "merge", "--input-json", input({ groupId })]);
  expect(res.code, res.output).toBe(0);
  expect(res.stdout).toContain('"merged"');
  expect(res.stdout).toContain(MERGE_PR_URL);
  expect(github.mergeCalls()).toHaveLength(1);
  await expectDoneEntry(h, groupId);
});

it("标准1/5：`orca work-group merge` 检查未绿时开 --auto 自动合并并等到合入、退出 0", async () => {
  const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending, PR.merged] });
  const res = await runOrca(server, ["work-group", "merge", "--input-json", input({ groupId })]);
  expect(res.code, res.output).toBe(0);
  expect(res.stdout).toContain('"merged"');
  expect(github.mergeCalls()[0] ?? []).toContain("--auto");
  await expectDoneEntry(h, groupId);
});

it("标准1/5：`orca work-group merge` 头提交对不上时拒合并、退出非 0，不调 gh pr merge、不写 done", async () => {
  const { h, github, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.merged] });
  const json = input({ groupId, headCommit: STALE_SHA });
  const res = await runOrca(server, ["work-group", "merge", "--input-json", json]);
  expect(res.code, res.output).not.toBe(0);
  expect(res.output.replaceAll(json, ""), "应是后台因头提交对不上拒合并（不算回显的原参数）").toMatch(/head/iu);
  expect(github.mergeCalls()).toEqual([]);
  expect(entriesOfKind(h, groupId, "done")).toEqual([]);
});

it("标准2/5：`orca work-groups merge` 真被踢出时退出非 0，输出带 ejected 与失败检查名称和链接，oin- 写 stuck", async () => {
  const { h, server, groupId } = await setup({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.ejected] });
  const res = await runOrca(server, ["work-groups", "merge", "--input-json", input({ groupId })]);
  expect(res.code, res.output).not.toBe(0);
  expect(res.output).toContain("ejected");
  for (const check of FAILED_CHECKS) {
    expect(res.output).toContain(check.name);
    expect(res.output).toContain(check.url);
  }
  await expectStuckEntry(h, groupId);
});

// 验收测试：#1098 标准 4——投放给角色的单文件轻量命令 `orca work-group queue <groupId> --issues 101,102,103`
// 转发 POST /work-groups/{groupId}/queue（请求体 { issues: number[] }），真后台 + 假 herdr-core，子进程跑生成出的脚本。
// 只看退出码、owg- 文档与负责人终端标签（接口最小约定见 work-groups-queue-1098-test-fixture.ts 开头）。
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { roleToken } from "./work-groups-855-test-fixture.ts";
import {
  bootQueue, createQueueHarness, expectLeadOn, leadLabels, queueState, setQueue, sideEffects,
} from "./work-groups-queue-1098-test-fixture.ts";

const STARTED_ISSUE = 123456;
const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  await runCleanups();
});

interface ThinRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 把轻量命令和一份凭证投放进临时目录，返回按这份凭证跑命令的函数。 */
function stageThinOrca(server: RunningServer, token: string, groupId: string): (args: readonly string[]) => Promise<ThinRun> {
  const dir = mkdtempSync(join(tmpdir(), "orca-1098-thin-"));
  scratch.push(dir);
  const script = join(dir, "orca");
  const tokenFile = join(dir, "cred.json");
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  writeFileSync(tokenFile, JSON.stringify({ token, backendUrl: `${server.baseUrl}/api` }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: `${server.baseUrl}/api`, ORCA_WORK_GROUP_ID: groupId };
  return (args) => new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 8_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
}

it("#1098 标准4：轻量命令 orca work-group queue <groupId> --issues 101,102,103 改队列，owg 当前单 = 队头 101，负责人 orca.ticket / orca.name 同步换成 #101", async () => {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const { server } = await bootQueue(qh);
  const { groupId } = await startGroup(server);
  const original = (await leadLabels(qh))["orca.name"];
  const orca = stageThinOrca(server, roleToken(server, "lead", groupId), groupId);

  const run = await orca(["work-group", "queue", groupId, "--issues", "101,102,103"]);

  expect(run.code, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 101, issueQueue: [101, 102, 103] });
  await expectLeadOn(qh, 101, original);
});

it("#1098 标准4：轻量命令改队列遇重复单号非 0 退出、本组 worker 凭证被后台 403 拒绝，队列与负责人标签都不动", async () => {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const { server } = await bootQueue(qh);
  const { groupId } = await startGroup(server);
  okJson(await setQueue(server, groupId, [101, 102]), "owner workGroups.setQueue");
  await expectLeadOn(qh, 101, `lead-1098 #${String(STARTED_ISSUE)}`);
  const settled = await sideEffects(qh, groupId);

  const duplicate = await stageThinOrca(server, server.ownerToken, groupId)(["work-group", "queue", groupId, "--issues", "101,102,101"]);
  const worker = await stageThinOrca(server, roleToken(server, "worker", groupId), groupId)(["work-group", "queue", groupId, "--issues", "103"]);

  expect(duplicate.code, `重复单号应非 0 退出：${duplicate.stdout}${duplicate.stderr}`).not.toBe(0);
  expect(worker.code, `worker 改队列应非 0 退出：${worker.stdout}${worker.stderr}`).not.toBe(0);
  expect(worker.stderr, "worker 改队列应被后台 403 拒绝").toMatch(/\b403\b|FORBIDDEN/u);
  expect(await sideEffects(qh, groupId), "被拒后 owg-、负责人标签都应原样").toEqual(settled);
});

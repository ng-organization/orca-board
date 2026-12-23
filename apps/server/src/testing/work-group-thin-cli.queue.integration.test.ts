// 轻量命令 `orca work-group queue <groupId> --issues 101,102,103` 改编排队列：真后台 + 假 herdr-core，子进程真跑生成出的脚本。
// 谁能改、哪些单号不收由 api/work-groups-http.test.ts 守；这里只看命令转发得对、被拒时退出码不是 0。
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { createQueueHarness, expectLeadOn, leadLabels, queueState, sideEffects } from "./work-group-queue-test-fixture.ts";
import { createIsolatedHome, runCleanups, startIsolatedServer } from "./work-group-server-test-fixture.ts";
import { roleToken } from "./work-group-spawn-test-fixture.ts";
import { runThinCli, stageThinCli } from "./work-group-thin-cli-test-fixture.ts";

afterEach(runCleanups);

const TIMEOUT_MS = 8_000;

it("本组负责人改队列后当前单和负责人标签换到队头；重复单号、worker 凭证都非 0 退出，什么都不动", async () => {
  const qh = await createQueueHarness(123456);
  // 测试不碰本机的 Tailscale：指到一个不存在的命令。
  const server = await startIsolatedServer(createIsolatedHome(qh).home, qh.ports, { ORCA_TAILSCALE_BIN: join(qh.root, "no-tailscale") });
  const { groupId } = await startGroup(server);
  const original = (await leadLabels(qh))["orca.name"];
  const queue = (who: string, token: string, issues: string) =>
    runThinCli(stageThinCli(join(qh.root, who), server.baseUrl, token, groupId), ["work-group", "queue", groupId, "--issues", issues], TIMEOUT_MS);

  const run = await queue("lead", roleToken(server, "lead", groupId), "101,102,103");
  expect.soft(run.code, `stdout: ${run.stdout}\nstderr: ${run.stderr}`).toBe(0);
  expect.soft(queueState(qh, groupId)).toMatchObject({ issueNumber: 101, issueQueue: [101, 102, 103] });
  await expect.soft(expectLeadOn(qh, 101, original)).resolves.toBeUndefined();

  const settled = await sideEffects(qh, groupId);
  const duplicate = await queue("owner", server.ownerToken, "101,102,101");
  expect.soft(duplicate.code, `重复单号应非 0 退出：${duplicate.stdout}${duplicate.stderr}`).not.toBe(0);
  const worker = await queue("worker", roleToken(server, "worker", groupId), "103");
  expect.soft(worker.code, `worker 改队列应非 0 退出：${worker.stdout}${worker.stderr}`).not.toBe(0);
  expect.soft(worker.stderr, "worker 改队列应被后台 403 拒绝").toMatch(/\b403\b|FORBIDDEN/u);
  expect(await sideEffects(qh, groupId), "被拒后文档、负责人标签都应原样").toEqual(settled);
});

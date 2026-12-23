// 验收测试：升级后台以后，不重起角色，它手里的 orca 照样能用。真跑角色目录里的那份 orca（子进程）、用它自己的凭证，连真后台。
// 文件换没换、换不成怎么写明，见 work-groups-role-cli-refresh.test.ts；这里只看「敲得通」。
import { afterEach, expect, it, vi } from "vitest";
import { MERGE_PR } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { inboxEntries } from "./work-group-api-test-fixture.ts";
import { REMOTE } from "./work-group-core-test-fixture.ts";
import { PR, adapterFor, createFakeGithub, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import { bootOn, createRefreshHarness, mentions, plantTerminal, recentErrors, reportedFor, retire, roleNamed, runOrca, startLead, startWorker, stopServers } from "./work-groups-role-cli-refresh-test-fixture.ts";

afterEach(async () => {
  await stopServers();
  await runMergeCleanups();
  await runCleanups();
});

const LINK = "https://example.com/org/repo/pull/1";
const REPORT = ["work-group", "report", "done", "--summary", "step one finished", "--link", LINK, "--evidence", "checks green"];

it("角色手里的 orca 是接口清单不同的上一版后台写的：换上新后台、不重起角色，远端工人上报、负责人起人和送合并各跑一次都成", async () => {
  const h = await createRefreshHarness();
  const github = createFakeGithub({ beforeMerge: [PR.queueGreen], afterMerge: [PR.inQueue, PR.merged] });
  const extra = { githubMergeAdapter: adapterFor(github), mergePollIntervalMs: 25 };
  const old = await bootOn(h, extra);
  const lead = await startLead(h, old);
  const worker = await startWorker(h, old, lead.groupId, "wk-there", REMOTE);
  expect(await runOrca(h, lead, old, ["work-group", "get"]), "升级以前是能用的").toMatchObject({ code: 0 });
  await retire(h, old, [lead, worker]);
  const server = await bootOn(h, extra);
  // 换需要一点时间：以只读的一条敲通为准，再各跑一次。
  await vi.waitFor(async () => {
    const tries = await Promise.all([lead, worker].map((role) => runOrca(h, role, server, ["work-group", "get"])));
    expect(tries.map((run) => run.code), tries.map((run) => run.output).join("\n")).toEqual([0, 0]);
  }, { timeout: 2_000, interval: 50 });
  const done = {
    report: await runOrca(h, worker, server, REPORT),
    spawn: await runOrca(h, lead, server, ["work-group", "spawn", "--role", "worker", "--machine", "m1", "--name", "wk-new", "--prompt", "Go."]),
    merge: await runOrca(h, lead, server, ["work-group", "merge", "--pr", String(MERGE_PR), "--wait-minutes", "1"]),
  };
  expect(done).toMatchObject({ report: { code: 0 }, spawn: { code: 0 }, merge: { code: 0 } });
  expect(JSON.stringify(inboxEntries(h, lead.groupId))).toContain("step one finished");
  expect(roleNamed(h, "wk-new").machine).toBe("m1");
  expect(github.mergeCalls()).toHaveLength(1);
});

it("只贴了角色标签、不是产品起的终端：重启后台，「最近出错」里没有它；同时弄丢目录的产品角色照报", async () => {
  const h = await createRefreshHarness();
  const old = await bootOn(h);
  const lead = await startLead(h, old);
  const worker = await startWorker(h, old, lead.groupId, "wk-here", "m1");
  await plantTerminal(h, "m1:t930", { ...worker.labels, "orca.name": "not-ours" }, ["codex"]);
  await retire(h, old, [lead, worker]);
  h.disk.drop(worker.machine, worker.dir);
  const server = await bootOn(h);
  await reportedFor(server, worker);
  const stranger = { machine: "m1", address: "t930", name: "not-ours" };
  expect((await recentErrors(server)).filter((item) => mentions(item.summary, stranger))).toEqual([]);
});

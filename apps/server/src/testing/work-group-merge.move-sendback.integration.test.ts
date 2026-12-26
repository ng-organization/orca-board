// 被挪的几张不能留在队外没人管：补送要一直试到送回、照提示重送要真的送、换了提交不替它送。
import { writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { MERGE_PR, MERGE_REMOTE, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { adapterFor, createQueueFakeGithub, runMergeCleanups, wrapGh, type QueueFakeGithub, type QueueScript } from "./work-group-merge-fake-github-test-fixture.ts";
import { MERGES_DOC, bootMerge, mergeOutput, mergeRequest } from "./work-group-merge-test-fixture.ts";
import { SETTLE, createHarness, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await runMergeCleanups();
  await runCleanups();
});

const QUEUE: QueueScript["entries"] = [
  { prNumber: 10, state: "AWAITING_CHECKS" },
  { prNumber: 12, state: "QUEUED" },
];
const numbers = (github: QueueFakeGithub): number[] => github.entries().map((entry) => entry.prNumber);

it("重启后接着送回，中间几次读不到账：之后还要再试，不能就此不管", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: [] });
  const first = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(first);
  await first.stop();
  h.core.writeDocDirect(MERGES_DOC, {
    tasks: [],
    moves: [{
      id: "acme/widgets#42:2026-12-25T00:00:00.000Z", groupId, remote: MERGE_REMOTE, repoSlug: "acme/widgets",
      targetPr: MERGE_PR, startedAt: "2026-12-25T00:00:00.000Z", entries: [{ prNumber: 12, prId: "PR_12", state: "removed" }],
    }],
  });
  const up = `${github.command}.up`;
  const command = wrapGh(github, [
    `answer(fs.existsSync(${JSON.stringify(up)}) ? run() : { status: 1, stdout: "", stderr: "HTTP 502: Bad Gateway\\n" });`,
  ]);
  const readDoc = h.core.client.getDoc?.bind(h.core.client);
  if (readDoc === undefined) throw new Error("the fake core has no getDoc");
  let down = false;
  let failed = 0;
  vi.spyOn(h.core.client, "getDoc").mockImplementation((params) => {
    if (!down || params.name !== MERGES_DOC) return readDoc(params);
    failed += 1;
    return Promise.reject(new Error("herdr-core did not answer"));
  });
  await bootMerge(h, { adapter: adapterFor({ ...github, command }) });
  down = true;
  // 账上没有在等合入的，读这份账的只有补送；隔几轮又读，说明它还在试。
  await vi.waitFor(() => { expect(failed, "读不到账也要接着试").toBeGreaterThanOrEqual(3); }, SETTLE);
  down = false;
  writeFileSync(up, "");
  await vi.waitFor(() => { expect(numbers(github), "PR 12 是我们移出去的，得送回队里").toEqual([12]); }, SETTLE);
});

it("送不回的那张，收到「再送一次」后马上照做：真的送进队", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: QUEUE, failReenqueueFor: { "12": 2 } });
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  mergeOutput(await mergeRequest(server, groupId, { pr: 12, wait: false }), "PR 12 is watched by the same group");
  const moved = mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "move");
  expect(moved["summary"]).toContain("#12 left outside the queue");
  expect(numbers(github)).toEqual([10, MERGE_PR]);
  const again = await mergeRequest(server, groupId, { pr: 12, wait: false });
  expect(numbers(github), `答的是：${again.text}`).toContain(12);
});

it("被挪的那张移出后换了提交：送回时带着原来的提交号，GitHub 好拒掉", async () => {
  const github = createQueueFakeGithub({ entries: QUEUE });
  const command = wrapGh(github, [
    `const res = run();`,
    `if (args.some((arg) => arg.startsWith("query=query"))) res.stdout = res.stdout.replaceAll('"id":"PR_12"', '"headRefOid":"${STALE_SHA}","id":"PR_12"');`,
    `answer(res);`,
  ]);
  await adapterFor({ ...github, command }).executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, moveForward: true });
  const back = github.enqueueCalls().filter((argv) => argv.includes("pullRequestId=PR_12"));
  expect(back).toHaveLength(1);
  expect(back[0]).toContain(`expectedHeadOid=${STALE_SHA}`);
});

it("挪到一半，有一张已经被别人排到后面去了：不再挪它", async () => {
  const github = createQueueFakeGithub({ entries: [...QUEUE, { prNumber: 13, state: "QUEUED" }, { prNumber: 14, state: "QUEUED" }] });
  let paused = 0;
  const sendThirteenBack = (): Promise<void> => {
    paused += 1;
    // 歇的那几秒里，有人把 13 移出又送回，后面还来了一张 50。
    if (paused === 1) {
      github.mutateEntries((list) => [...list.filter((entry) => entry.prNumber !== 13), { prNumber: 13, position: 1, state: "QUEUED" }, { prNumber: 50, position: 1, state: "QUEUED" }]);
    }
    return Promise.resolve();
  };
  const res = await adapterFor(github, { sleep: sendThirteenBack }).executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, moveForward: true });
  expect(numbers(github), "13 已经在后面，再挪就白白排到 50 后面").toEqual([10, MERGE_PR, 12, 13, 50, 14]);
  expect(res.movedPrs).toEqual([12, 14]);
});

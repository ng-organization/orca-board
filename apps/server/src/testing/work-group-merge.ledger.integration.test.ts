// 写账和送回时的先后：判离队的那一笔正要落账时又送了一次；旧备注清掉以后补报不写回来；送回第二次之前换了提交。
import { workGroupInboxDocName } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { HEAD_SHA, MERGE_PR, MERGE_REMOTE, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { adapterFor, createQueueFakeGithub, runMergeCleanups, wrapGh, type QueueScript } from "./work-group-merge-fake-github-test-fixture.ts";
import { MERGES_DOC, bootMerge, entriesOfKind, mergeOutput, mergeRequest, mergeTasks } from "./work-group-merge-test-fixture.ts";
import { SETTLE, createHarness, runCleanups, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await runMergeCleanups();
  await runCleanups();
});

/** 写共享文档之前先过一遍 `before`：它可以先做别的事，也可以抛错让这一次写失败。 */
function beforeWrite(h: Harness, before: (name: string, value: string) => Promise<void>): void {
  const write = h.core.dispatch.setDoc?.bind(h.core.dispatch);
  if (write === undefined) throw new Error("the fake core has no setDoc");
  vi.spyOn(h.core.dispatch, "setDoc").mockImplementation(async (params) => {
    await before(params.name, JSON.stringify(params.value));
    return write(params);
  });
}

it("判离队的那一笔正要落账，重送抢在前头做完：判不成，接着等，合入了要报", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: [] });
  const real = adapterFor(github);
  let merged = false;
  const server = await bootMerge(h, {
    adapter: {
      inspectPullRequestMergeState: async (params) => {
        const seen = await real.inspectPullRequestMergeState(params);
        return seen.ok && merged ? { ...seen, state: "MERGED", isInMergeQueue: false } : seen;
      },
      executePullRequestMerge: (params) => real.executePullRequestMerge(params),
    },
  });
  const { groupId } = await startGroup(server);
  mergeOutput(await mergeRequest(server, groupId, { wait: false }), "first send");
  let resent = 0;
  beforeWrite(h, async (name, value) => {
    if (resent > 0 || name !== MERGES_DOC || !value.includes('"status":"ejected"')) return;
    resent += 1;
    mergeOutput(await mergeRequest(server, groupId, { wait: false }), "send again");
  });
  github.mutateEntries(() => []);
  await vi.waitFor(() => { expect(resent).toBe(1); }, SETTLE);
  await vi.waitFor(() => { expect(github.entries().map((entry) => entry.prNumber)).toEqual([MERGE_PR]); }, SETTLE);
  merged = true;
  await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "done"), "合入了要报给负责人").toHaveLength(1); }, SETTLE);
  expect(entriesOfKind(h, groupId, "stuck"), "它在队里，不该报离队").toEqual([]);
  expect(mergeTasks(h, groupId).map((task) => task["status"])).toEqual(["merged"]);
});

const QUEUE: QueueScript["entries"] = [
  { prNumber: 10, state: "AWAITING_CHECKS" },
  { prNumber: 12, state: "QUEUED" },
];

it("送不回的那张重送以后，没报完的那次挪动接着补报，不把「再送一次」写回来", async () => {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries: QUEUE, failReenqueueFor: { "12": 2 } });
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  mergeOutput(await mergeRequest(server, groupId, { pr: 12, wait: false }), "PR 12 is watched by the same group");
  const waiting = (): unknown[] => {
    const doc = h.core.readDoc(MERGES_DOC).value;
    const tasks = typeof doc === "object" && doc !== null && "tasks" in doc && Array.isArray(doc.tasks) ? doc.tasks : [];
    return tasks.filter((task: unknown) => typeof task === "object" && task !== null && "prNumber" in task && task.prNumber === 12 && "status" in task && task.status === "waiting");
  };
  let inboxDown = true;
  let failed = 0;
  beforeWrite(h, (name, value) => {
    // 挪动发的那条卡住通知写不进收件箱，这次挪动就一直留在账上、一直补报。
    if (!inboxDown || name !== workGroupInboxDocName(groupId) || !value.includes('"move:')) return Promise.resolve();
    failed += 1;
    return Promise.reject(new Error("disk full"));
  });
  mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "move");
  mergeOutput(await mergeRequest(server, groupId, { pr: 12, wait: false }), "send again");
  const seen = failed;
  await vi.waitFor(() => { expect(failed, "重送以后至少又补报过一轮").toBeGreaterThanOrEqual(seen + 2); }, SETTLE);
  expect(waiting()).toHaveLength(1);
  expect(JSON.stringify(waiting())).not.toContain("send it again");
  inboxDown = false;
  await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "stuck").length).toBeGreaterThanOrEqual(1); }, SETTLE);
});

it("送回第一次失败后它换了提交：不再送第二次，照实报没送回", async () => {
  const github = createQueueFakeGithub({ entries: QUEUE, failReenqueueFor: { "12": 1 } });
  const command = wrapGh(github, [
    `const res = run();`,
    `const mark = __filename + ".pushed";`,
    `if (args.some((arg) => arg.includes("enqueuePullRequest")) && res.status !== 0) fs.appendFileSync(mark, "x");`,
    `if (args.includes("number=12") && fs.existsSync(mark)) res.stdout = res.stdout.replaceAll(${JSON.stringify(HEAD_SHA)}, ${JSON.stringify(STALE_SHA)});`,
    `answer(res);`,
  ]);
  // 送回时带着的是它移出前的提交号。
  const listed = wrapGh({ ...github, command }, [
    `const res = run();`,
    `if (args.some((arg) => arg.startsWith("query=query"))) res.stdout = res.stdout.replaceAll('"id":"PR_12"', '"headRefOid":"${HEAD_SHA}","id":"PR_12"');`,
    `answer(res);`,
  ]);
  const res = await adapterFor({ ...github, command: listed }).executePullRequestMerge({ remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, moveForward: true });
  expect(github.enqueueCalls().filter((argv) => argv.includes("pullRequestId=PR_12")), "新提交没人要它合").toHaveLength(1);
  expect(res.lostPrs).toEqual([{ prNumber: 12, checked: true }]);
});

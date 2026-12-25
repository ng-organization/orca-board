// 往前排的账：同一仓库一次只挪一趟、记不上账就不移出、送不回两组都知道、后台重启接着送回、旧账文档照样读得进。
import { readFileSync, writeFileSync } from "node:fs";
import { WorkGroupMergesDocSchema, parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  PR,
  adapterFor,
  createFakeGithub,
  createQueueFakeGithub,
  prState,
  runMergeCleanups,
  type QueueFakeGithub,
  type QueueScript,
} from "./work-group-merge-fake-github-test-fixture.ts";
import { MERGES_DOC, NEW_LEAD, bootMerge, bootMergeGroup, entriesOfKind, expectRefused, mergeOutput, mergeRequest, mergeTasks } from "./work-group-merge-test-fixture.ts";
import { HEAD_SHA, MERGE_PR, MERGE_REMOTE } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { LEAD, SETTLE, createHarness, runCleanups, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

const QUEUE: QueueScript["entries"] = [
  { prNumber: 10, state: "AWAITING_CHECKS" },
  { prNumber: 12, state: "QUEUED" },
  { prNumber: 13, state: "QUEUED" },
];

const BookSchema = z.looseObject({
  moves: z.array(z.looseObject({ entries: z.array(z.looseObject({ prNumber: z.number(), state: z.string() })) })).optional(),
});

function book(h: Harness): z.infer<typeof BookSchema>["moves"] {
  return BookSchema.parse(h.core.readDoc(MERGES_DOC).value ?? {}).moves;
}

const numbers = (github: QueueFakeGithub): number[] => github.entries().map((entry) => entry.prNumber);

async function boot(script: QueueScript, options: Parameters<typeof adapterFor>[1] = {}): Promise<{
  readonly h: Harness;
  readonly github: QueueFakeGithub;
  readonly server: Awaited<ReturnType<typeof bootMerge>>;
  readonly groupId: string;
}> {
  const h = await createHarness();
  const github = createQueueFakeGithub(script);
  const server = await bootMerge(h, { adapter: adapterFor(github, options) });
  const { groupId } = await startGroup(server);
  return { h, github, server, groupId };
}

/** 挪动停在「移出了 12、送回了、歇着」那一步，直到 release。 */
function gate(): { readonly sleep: () => Promise<void>; readonly release: () => void } {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { sleep: () => held, release: () => { release(); } };
}

async function morePolls(github: QueueFakeGithub, reads: number): Promise<void> {
  const before = github.graphqlCallCount();
  await vi.waitFor(() => { expect(github.graphqlCallCount()).toBeGreaterThanOrEqual(before + reads); }, SETTLE);
}

describe("同一个仓库一次只挪一趟", () => {
  it("挪动中：别的 PR 再往前排、正在挪的目标和已移出的再送，都回「正在挪」，账上每张只记一次", async () => {
    const pause = gate();
    const { h, github, server, groupId } = await boot({ entries: QUEUE, rateLimitRemaining: 1 }, { sleep: pause.sleep });
    const moving = mergeRequest(server, groupId, { wait: false, moveForward: true });
    await vi.waitFor(() => { expect(github.enqueueCalls()).toHaveLength(1); }, SETTLE);
    expect(numbers(github)).toEqual([10, 13, MERGE_PR]);
    const before = github.enqueueCalls().length + github.dequeueCalls().length;
    for (const request of [{ pr: 13, moveForward: true }, { pr: 12 }, { pr: MERGE_PR }]) {
      const res = await mergeRequest(server, groupId, { wait: false, ...request });
      expectRefused(res, JSON.stringify(request));
      expect(res.text).toContain("nothing was done");
    }
    expect(github.enqueueCalls().length + github.dequeueCalls().length).toBe(before);
    expect(book(h)?.flatMap((move) => move.entries.map((entry) => entry.prNumber))).toEqual([12]);
    pause.release();
    mergeOutput(await moving, "move");
    expect(book(h)).toEqual([]);
    mergeOutput(await mergeRequest(server, groupId, { wait: false, pr: 13, moveForward: true }), "after the move");
  });
});

describe("账写不进去就不移出", () => {
  it("记不上「移出了」：一张都不动，说明停了", async () => {
    const { h, github, server, groupId } = await boot({ entries: QUEUE });
    const write = h.core.dispatch.setDoc?.bind(h.core.dispatch);
    if (write === undefined) throw new Error("the fake core has no setDoc");
    vi.spyOn(h.core.dispatch, "setDoc").mockImplementation(async (params) => {
      if (params.name === MERGES_DOC && JSON.stringify(params.value).includes('"removed"')) throw new Error("disk full");
      return write(params);
    });
    const out = mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "move");
    expect(github.dequeueCalls()).toEqual([]);
    expect(out["movedForward"]).not.toBe(true);
    expect(out["summary"]).toContain("could not record the move");
  });
});

describe("一张都没挪", () => {
  it("前面只有在跑的：不说往前排成了", async () => {
    const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }] });
    const res = await adapterFor(github).executePullRequestMerge({
      remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, moveForward: true,
    });
    expect(github.dequeueCalls()).toEqual([]);
    expect(res.movedForward).toBe(false);
    expect(res.queuePosition).toBe(2);
    expect(res.message).toContain("was not moved forward");
  });
});

describe("最后那一眼没看成", () => {
  it("挪完读不到队列：说没看成，不说往前排成了、不填位置", async () => {
    const github = createQueueFakeGithub({ entries: QUEUE });
    const command = `${github.command}-last-read-fails`;
    writeFileSync(command, [
      `#!${process.execPath}`,
      `const fs = require("node:fs");`,
      `const args = process.argv.slice(2);`,
      `const sent = ${JSON.stringify(`${command}.sent`)};`,
      `const isRead = args.some((arg) => arg.startsWith("query=query"));`,
      // 12、13 都送回去以后，下一次读就是最后那一眼。
      `if (isRead && fs.existsSync(sent) && fs.readFileSync(sent, "utf8").length >= 2) { process.stderr.write("HTTP 502: Bad Gateway\\n"); process.exit(1); }`,
      `if (args.some((arg) => arg.includes("enqueuePullRequest"))) fs.appendFileSync(sent, "x");`,
      `const run = require("node:child_process").spawnSync(${JSON.stringify(github.command)}, args, { encoding: "utf8" });`,
      `process.stdout.write(run.stdout); process.stderr.write(run.stderr); process.exitCode = run.status;`,
    ].join("\n"), { encoding: "utf8", mode: 0o755 });
    const res = await adapterFor({ ...github, command }).executePullRequestMerge({
      remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1, moveForward: true,
    });
    expect(numbers(github)).toEqual([10, MERGE_PR, 12, 13]);
    expect(res.movedForward).toBe(false);
    expect(res.queuePosition).toBeNull();
    expect(res.message).toContain("could not read the queue");
  });
});

describe("送不回去，两边都知道", () => {
  it("那张自己的组照常收到离队并写明原因，挪的这组收 stuck", async () => {
    const { h, github, server, groupId } = await boot({ entries: QUEUE, failReenqueueFor: { "12": 1000 } });
    await h.core.addTerminal(NEW_LEAD);
    const owner = await startGroup(server, NEW_LEAD);
    mergeOutput(await mergeRequest(server, owner.groupId, { pr: 12, wait: false }), "PR 12 is watched by another group");
    await morePolls(github, 2);
    const out = mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "move");
    expect(out["summary"]).toContain("#12 left outside the queue");
    const mine = entriesOfKind(h, groupId, "stuck").map((entry) => String(entry["summary"]));
    expect(mine.join("\n")).toContain(`to move PR #${String(MERGE_PR)} forward and not sent back; send it again`);
    await vi.waitFor(() => {
      const theirs = entriesOfKind(h, owner.groupId, "stuck").map((entry) => String(entry["summary"]));
      expect(theirs).toHaveLength(1);
      expect(theirs[0]).toContain("PR #12");
      expect(theirs[0]).toContain(`to move PR #${String(MERGE_PR)} forward and not sent back; send it again`);
    }, SETTLE);
    expect(book(h)).toEqual([]);
  });
});

describe("后台中途重启", () => {
  function interrupted(h: Harness, groupId: string, headCommit?: string): void {
    h.core.writeDocDirect(MERGES_DOC, {
      tasks: [],
      moveRevision: 3,
      moves: [{
        id: "acme/widgets#42:2026-12-25T00:00:00.000Z", groupId, remote: MERGE_REMOTE, repoSlug: "acme/widgets",
        targetPr: MERGE_PR, startedAt: "2026-12-25T00:00:00.000Z",
        entries: [{ prNumber: 12, prId: "PR_12", state: "removed", ...(headCommit === undefined ? {} : { headCommit }) }],
      }],
    });
  }

  it("账上移出了、队里没有：送回队尾，账销掉", async () => {
    const h = await createHarness();
    const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }] });
    const first = await bootMerge(h, { adapter: adapterFor(github) });
    const { groupId } = await startGroup(first);
    await first.stop();
    interrupted(h, groupId);
    await bootMerge(h, { adapter: adapterFor(github) });
    await vi.waitFor(() => { expect(numbers(github)).toEqual([10, 12]); expect(book(h)).toEqual([]); }, SETTLE);
    expect(github.dequeueCalls()).toEqual([]);
    expect(entriesOfKind(h, groupId, "stuck")).toEqual([]);
  });

  it("移出以后它换了提交：不替它送，收 stuck", async () => {
    const h = await createHarness();
    const github = createQueueFakeGithub({ entries: [] });
    const first = await bootMerge(h, { adapter: adapterFor(github) });
    const { groupId } = await startGroup(first);
    await first.stop();
    interrupted(h, groupId, "f".repeat(40));
    await bootMerge(h, { adapter: adapterFor(github) });
    await vi.waitFor(() => { expect(entriesOfKind(h, groupId, "stuck")).toHaveLength(1); expect(book(h)).toEqual([]); }, SETTLE);
    expect(github.enqueueCalls()).toEqual([]);
  });

  it("GitHub 读不到：账留着，读得到了再送回", async () => {
    const h = await createHarness();
    const github = createQueueFakeGithub({ entries: [] });
    const flaky = `${github.command}-down`;
    writeFileSync(flaky, [
      `#!${process.execPath}`,
      `const fs = require("node:fs");`,
      `if (!fs.existsSync(${JSON.stringify(`${flaky}.up`)})) { fs.appendFileSync(${JSON.stringify(`${flaky}.down`)}, "x"); process.stderr.write("HTTP 502: Bad Gateway\\n"); process.exit(1); }`,
      `const run = require("node:child_process").spawnSync(${JSON.stringify(github.command)}, process.argv.slice(2), { encoding: "utf8" });`,
      `process.stdout.write(run.stdout); process.stderr.write(run.stderr); process.exitCode = run.status;`,
    ].join("\n"), { encoding: "utf8", mode: 0o755 });
    const first = await bootMerge(h, { adapter: adapterFor(github) });
    const { groupId } = await startGroup(first);
    await first.stop();
    interrupted(h, groupId);
    await bootMerge(h, { adapter: adapterFor({ ...github, command: flaky }) });
    // 两次读不到以上，说明已经隔了一轮又试过。
    await vi.waitFor(() => { expect(readFileSync(`${flaky}.down`, "utf8").length).toBeGreaterThan(2); }, SETTLE);
    expect(book(h)).toHaveLength(1);
    writeFileSync(`${flaky}.up`, "");
    await vi.waitFor(() => { expect(numbers(github)).toEqual([12]); expect(book(h)).toEqual([]); }, SETTLE);
  });
});

describe("旧的账文档", () => {
  it("没有 moves、moveRevision 照样读得进，在等合入的不丢", async () => {
    const h = await createHarness();
    const github = createQueueFakeGithub({ entries: QUEUE });
    const first = await bootMerge(h, { adapter: adapterFor(github) });
    const { groupId } = await startGroup(first);
    mergeOutput(await mergeRequest(first, groupId, { wait: false }), "waiting");
    await first.stop();
    const old = WorkGroupMergesDocSchema.parse(parseJson(JSON.stringify({ tasks: mergeTasks(h, groupId) }), z.unknown()));
    h.core.writeDocDirect(MERGES_DOC, old);
    expect(old).not.toHaveProperty("moves");
    await bootMerge(h, { adapter: adapterFor(github) });
    await morePolls(github, 2);
    github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
    await vi.waitFor(() => { expect(mergeTasks(h, groupId).map((task) => task["status"])).toEqual(["ejected"]); }, SETTLE);
    expect(h.core.sendsTo(LEAD).length).toBeGreaterThan(0);
  });
});

const JUMP = { remote: MERGE_REMOTE, pr: MERGE_PR, jump: true, retryAttempts: 1, retryBackoffSeconds: 1 } as const;

describe("真插队", () => {
  it("确认清单里不列自己：自己已经在跑，只点名别人那几张", async () => {
    const github = createQueueFakeGithub({ entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }, { prNumber: MERGE_PR, state: "AWAITING_CHECKS" }] });
    const res = await adapterFor(github).executePullRequestMerge(JUMP);
    expect(res.message).toContain("#10");
    expect(res.message).not.toContain(`#${String(MERGE_PR)}`);
  });

  it("插队时 GitHub 说提交号变了：按提交号对不上报", async () => {
    const reply = prState({ requiresMergeQueue: true, rollupState: "SUCCESS" });
    const number = `"number":${String(MERGE_PR)}`;
    const changed = { exitCode: 1, stderr: "GraphQL: Head branch was modified. Review and try again. (enqueuePullRequest)\n" };
    const github = createFakeGithub({ beforeMerge: [{ ...reply, stdout: (reply.stdout ?? "").replace(number, `"id":"PR_42",${number}`) }, changed] });
    const res = await adapterFor(github).executePullRequestMerge({ ...JUMP, confirmJump: true, expectedHeadCommit: HEAD_SHA });
    expect(res).toMatchObject({ ok: false, outcome: "head_mismatch" });
  });
});

it("自动合并还开着、暂时不在队里的那几轮不算离队：之后真掉出来照样先等一轮", async () => {
  const gone = prState({ requiresMergeQueue: true, rollupState: "SUCCESS" });
  const { server, groupId } = await bootMergeGroup({
    beforeMerge: [PR.queuePending],
    afterMerge: [PR.inQueue, PR.inQueue, PR.autoMergePending, PR.autoMergePending, gone, PR.inQueue, PR.merged],
  });
  expect(mergeOutput(await mergeRequest(server, groupId), "merge").status).toBe("merged");
});

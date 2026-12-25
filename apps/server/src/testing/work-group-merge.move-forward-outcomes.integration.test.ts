// 送合并往前排：等合入、补送不成、挪不动、没进队、真插队这几种结果都要照实说，不丢人、不误报。
// 跟 work-group-merge.move-forward.integration.test.ts 用同一套假 gh（QueueFakeGithub / FakeGithub）。
import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createGithubMergeAdapter } from "../adapters/github-merge.ts";
import type { GithubMergeParams } from "../adapters/github-merge-rules.ts";
import { BASE_SHA, HEAD_SHA, MERGE_PR, MERGE_REMOTE, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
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
import { bootMerge, entriesOfKind, mergeOutput, mergeRequest } from "./work-group-merge-test-fixture.ts";
import { ISSUE, SETTLE, createHarness, inboxEntries, runCleanups, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

const PARAMS: GithubMergeParams = { remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1 };
const RUNNING_THEN_QUEUED: QueueScript["entries"] = [
  { prNumber: 10, state: "AWAITING_CHECKS" },
  { prNumber: 12, state: "QUEUED" },
  { prNumber: 13, state: "QUEUED" },
];

async function bootQueueGroup(script: QueueScript, options: Parameters<typeof adapterFor>[1] = {}): Promise<{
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

async function morePolls(github: QueueFakeGithub, reads: number): Promise<void> {
  const before = github.graphqlCallCount();
  await vi.waitFor(() => { expect(github.graphqlCallCount()).toBeGreaterThanOrEqual(before + reads); }, SETTLE);
}

const numbers = (github: QueueFakeGithub): number[] => github.entries().map((entry) => entry.prNumber);

/** 移出 PR 12 这一步 gh 报错；executed 为真时 GitHub 其实已经移出了（超时、502 就是这样）。 */
function failDequeueOf12(github: QueueFakeGithub, executed: boolean): string {
  const command = `${github.command}-dequeue-fails`;
  writeFileSync(command, [
    `#!${process.execPath}`,
    `const { spawnSync } = require("node:child_process");`,
    `const args = process.argv.slice(2);`,
    `const hit = args.some((arg) => arg.includes("dequeuePullRequest")) && args.includes("id=PR_12");`,
    `const run = hit && ${String(!executed)} ? { status: 1, stdout: "", stderr: "" } : spawnSync(${JSON.stringify(github.command)}, args, { encoding: "utf8" });`,
    `process.stdout.write(hit ? "" : run.stdout);`,
    `process.stderr.write(hit ? "HTTP 502: Bad Gateway\\n" : run.stderr);`,
    `process.exitCode = hit ? 1 : run.status;`,
  ].join("\n"), { encoding: "utf8", mode: 0o755 });
  return command;
}

describe("往前排以后照样等到合入", () => {
  it("默认（wait）带 moveForward：不马上返回，等到有结果才答", async () => {
    const { github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED });
    let answered = false;
    const pending = mergeRequest(server, groupId, { moveForward: true }).finally(() => { answered = true; });
    await vi.waitFor(() => { expect(numbers(github)).toEqual([10, MERGE_PR, 12, 13]); }, SETTLE);
    await morePolls(github, 4);
    expect.soft(answered, "还在队里就不该返回").toBe(false);
    github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
    expect(mergeOutput(await pending, "moveForward wait").status).toBe("ejected");
  });

  it("已经有人在等这张合入，再带 moveForward 送一次：原来那个接着等", async () => {
    const { github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED });
    let answered = false;
    const waiting = mergeRequest(server, groupId).finally(() => { answered = true; });
    await vi.waitFor(() => { expect(numbers(github)).toEqual([10, 12, 13, MERGE_PR]); }, SETTLE);
    await morePolls(github, 3);
    mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "second send");
    expect(numbers(github)).toEqual([10, MERGE_PR, 12, 13]);
    await morePolls(github, 3);
    expect.soft(answered, "往前排不该把正在等的那次打断").toBe(false);
    github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
    expect(mergeOutput(await waiting, "first wait").status).toBe("ejected");
  });
});

describe("挪动的结果照实说", () => {
  it("收件箱写明往前排过、挪了哪几张", async () => {
    const { h, github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED });
    mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "moveForward");
    github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
    await vi.waitFor(() => {
      const text = inboxEntries(h, groupId).map((entry) => String(entry["summary"])).join("\n");
      expect(text).toContain("#12");
      expect(text).toContain("#13");
    }, SETTLE);
  });

  it("补送也没成：点名哪一张还在队外，不说已经送回", async () => {
    const { github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED, failReenqueueFor: { "12": 1000 } });
    const res = await mergeRequest(server, groupId, { wait: false, moveForward: true });
    expect(numbers(github)).not.toContain(12);
    expect.soft(res.text).toContain("#12");
    expect.soft(res.text).not.toMatch(/sent (?:PR )?(?:back )?to (?:the )?(?:queue )?tail/iu);
  });

  it("移出那一步报错、其实已经移出：要送回队里", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED });
    const adapter = createGithubMergeAdapter({ ghCommand: failDequeueOf12(github, true), timeoutMs: 4_000, sleep: () => Promise.resolve() });
    await github.track(adapter.executePullRequestMerge({ ...PARAMS, moveForward: true }));
    expect(numbers(github), "PR 12 不能留在队外").toContain(12);
  });

  it("移不出来、它还排在前面：不说往前排成了", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED.slice(0, 2) });
    const adapter = createGithubMergeAdapter({ ghCommand: failDequeueOf12(github, false), timeoutMs: 4_000, sleep: () => Promise.resolve() });
    const res = await github.track(adapter.executePullRequestMerge({ ...PARAMS, moveForward: true }));
    expect(numbers(github)).toEqual([10, 12, MERGE_PR]);
    expect(res.movedForward).not.toBe(true);
  });

  it("挪到一半自己被移出了队：不再接着挪别人的", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED });
    const leaveQueue = (): Promise<void> => {
      github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
      return Promise.resolve();
    };
    const res = await adapterFor(github, { sleep: leaveQueue }).executePullRequestMerge({ ...PARAMS, moveForward: true });
    expect.soft(numbers(github)).toEqual([10, 13, 12]);
    expect(res.movedForward).not.toBe(true);
  });

  it("检查没过完、只开了自动合并、还没进队：不说往前排成了", async () => {
    const github = createFakeGithub({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
    const res = await adapterFor(github).executePullRequestMerge({ ...PARAMS, moveForward: true });
    expect.soft(res.outcome).toBe("auto_merge_enabled");
    expect(res.movedForward).not.toBe(true);
  });
});

it("检查已经跑过、等着合入（MERGEABLE）的那张不挪", async () => {
  const github = createQueueFakeGithub({
    entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }, { prNumber: 11, state: "MERGEABLE" }, { prNumber: 12, state: "QUEUED" }],
  });
  const res = await adapterFor(github).executePullRequestMerge({ ...PARAMS, moveForward: true });
  expect(numbers(github)).toEqual([10, 11, MERGE_PR, 12]);
  expect(res.movedPrs).toEqual([12]);
});

it("合不进去、等着被踢的（UNMERGEABLE）那张不挪：只挪还没开跑的", async () => {
  const github = createQueueFakeGithub({
    entries: [{ prNumber: 10, state: "AWAITING_CHECKS" }, { prNumber: 11, state: "UNMERGEABLE" }, { prNumber: 12, state: "QUEUED" }],
  });
  const res = await adapterFor(github).executePullRequestMerge({ ...PARAMS, moveForward: true });
  expect(numbers(github)).toEqual([10, 11, MERGE_PR, 12]);
  expect(res.movedPrs).toEqual([12]);
});

describe("真插队跟平常送合并守一样的规矩", () => {
  const JUMP: GithubMergeParams = { ...PARAMS, jump: true, confirmJump: true };

  it("队列用 rebase、分支带合并提交：不插，不打断在跑的", async () => {
    const reply = prState({
      requiresMergeQueue: true, queueMergeMethod: "REBASE", rollupState: "SUCCESS",
      commits: [{ oid: HEAD_SHA, parents: [BASE_SHA, "e".repeat(40)] }],
    });
    const number = `"number":${String(MERGE_PR)}`;
    const github = createFakeGithub({ beforeMerge: [{ ...reply, stdout: (reply.stdout ?? "").replace(number, `"id":"PR_42",${number}`) }] });
    expect(await adapterFor(github).executePullRequestMerge(JUMP)).toMatchObject({ ok: false, outcome: "merge_commits" });
    expect(github.graphqlCallCount(), "只读了一次状态，没有发插队").toBe(1);
  });

  it("插队带上看过的提交号，中间换了提交 GitHub 会拒", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED });
    expect(await adapterFor(github).executePullRequestMerge(JUMP)).toMatchObject({ ok: true });
    expect(JSON.stringify(github.enqueueCalls())).toContain(HEAD_SHA);
  });

  it("已经在队里、自动合并也还开着：没确认照样不插", async () => {
    const queued = prState({ requiresMergeQueue: true, isInMergeQueue: true, autoMergeEnabled: true, rollupState: "SUCCESS" });
    const github = createFakeGithub({ beforeMerge: [queued] });
    expect(await adapterFor(github).executePullRequestMerge({ ...PARAMS, jump: true })).toMatchObject({ ok: false });
  });

  it("插成了：输出写明这次是插队", async () => {
    const { server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED });
    const res = await mergeRequest(server, groupId, { wait: false, jump: true, confirmJump: true });
    expect(mergeOutput(res, "jump")["summary"]).toMatch(/jump|front of the queue/iu);
  });

  it("仓库没有合并队列：照常合，写明没有队可排", async () => {
    const github = createQueueFakeGithub({ entries: [], requiresMergeQueue: false });
    expect(await adapterFor(github).executePullRequestMerge(JUMP)).toMatchObject({ ok: true, outcome: "merged", noMergeQueue: true });
  });
});

/** 真 gh 外面套一层：`body` 里拿得到 args 和 run()（照原样跑假 gh），自己决定回什么。 */
function wrapGh(github: QueueFakeGithub, body: readonly string[]): string {
  const command = `${github.command}-wrapped`;
  writeFileSync(command, [
    `#!${process.execPath}`,
    `const { spawnSync } = require("node:child_process");`,
    `const fs = require("node:fs");`,
    `const args = process.argv.slice(2);`,
    `const run = () => spawnSync(${JSON.stringify(github.command)}, args, { encoding: "utf8" });`,
    `const answer = (res) => { process.stdout.write(res.stdout); process.stderr.write(res.stderr); process.exitCode = res.status; };`,
    `const seen = (name) => { const file = ${JSON.stringify(command)} + "." + name; const n = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0; fs.writeFileSync(file, String(n + 1)); return n; };`,
    ...body,
  ].join("\n"), { encoding: "utf8", mode: 0o755 });
  return command;
}

describe("往前排不等于合入了", () => {
  it("排成了但还没合入：收件箱里不能有「做完」，这张单登记的隔离会话也不能停", async () => {
    const { h, github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED });
    const isolatedSessions = [{ machineCode: "m1", sessionName: "orca-iso-moving", issueNumber: ISSUE }];
    const rosterOf = (): Readonly<Record<string, unknown>> => z.record(z.string(), z.unknown()).parse(h.core.readDoc(`owg-${groupId}`).value);
    h.core.writeDocDirect(`owg-${groupId}`, { ...rosterOf(), isolatedSessions });
    mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "moveForward");
    await morePolls(github, 3);
    expect.soft(entriesOfKind(h, groupId, "done"), "「做完」会让看板把整组当成做完").toEqual([]);
    expect(rosterOf()["isolatedSessions"], "还没合入，不能按合入去收").toEqual(isolatedSessions);
  });

  it("只开了自动合并、还没进队：收件箱里也不能有「做完」，输出说明没往前排", async () => {
    const h = await createHarness();
    const github = createFakeGithub({ beforeMerge: [PR.queuePending], afterMerge: [PR.autoMergePending] });
    const server = await bootMerge(h, { adapter: adapterFor(github) });
    const { groupId } = await startGroup(server);
    const first = mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "first send");
    expect.soft(first["summary"]).toMatch(/not in the merge queue yet|cannot move forward|not moved/iu);
    mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "second send");
    expect(entriesOfKind(h, groupId, "done")).toEqual([]);
  });
});

describe("看不清的时候不乱说", () => {
  it("挪到一半自己换了提交：停下，不再接着挪别人的", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED });
    const command = wrapGh(github, [
      `const res = run();`,
      `const moved = ${JSON.stringify(`${github.command}-moved`)};`,
      `if (fs.existsSync(moved)) res.stdout = res.stdout.replaceAll(${JSON.stringify(HEAD_SHA)}, ${JSON.stringify(STALE_SHA)});`,
      `if (args.some((arg) => arg.includes("dequeuePullRequest"))) fs.writeFileSync(moved, "");`,
      `answer(res);`,
    ]);
    const adapter = createGithubMergeAdapter({ ghCommand: command, timeoutMs: 4_000, sleep: () => Promise.resolve() });
    const res = await github.track(adapter.executePullRequestMerge({ ...PARAMS, moveForward: true }));
    expect.soft(numbers(github)).toEqual([10, 13, MERGE_PR, 12]);
    expect(res.movedForward).not.toBe(true);
  });

  it("送进队以后那一眼没读到：一张都没挪，不说往前排成了", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED });
    const command = wrapGh(github, [
      `const isRead = args.some((arg) => arg.startsWith("query=query"));`,
      `answer(isRead && seen("reads") === 1 ? { stdout: "", stderr: "HTTP 502: Bad Gateway\\n", status: 1 } : run());`,
    ]);
    const adapter = createGithubMergeAdapter({ ghCommand: command, timeoutMs: 4_000, sleep: () => Promise.resolve() });
    const res = await github.track(adapter.executePullRequestMerge({ ...PARAMS, moveForward: true }));
    expect(numbers(github)).toEqual([10, 12, 13, MERGE_PR]);
    expect(res.movedForward).not.toBe(true);
  });

  it("送回那一步报错、其实已经送回：不说它还在队外", async () => {
    const github = createQueueFakeGithub({ entries: RUNNING_THEN_QUEUED });
    const command = wrapGh(github, [
      `const isRequeue = args.some((arg) => arg.includes("enqueuePullRequest")) && args.includes("pullRequestId=PR_12");`,
      `if (!isRequeue) answer(run());`,
      `else if (seen("requeue") === 0) { run(); answer({ stdout: "", stderr: "HTTP 502: Bad Gateway\\n", status: 1 }); }`,
      `else answer({ stdout: "", stderr: "GraphQL: Pull request is already in the merge queue\\n", status: 1 });`,
    ]);
    const adapter = createGithubMergeAdapter({ ghCommand: command, timeoutMs: 4_000, sleep: () => Promise.resolve() });
    const res = await github.track(adapter.executePullRequestMerge({ ...PARAMS, moveForward: true }));
    expect(numbers(github)).toContain(12);
    expect(res.message).not.toMatch(/outside the queue/iu);
  });
});

it("往前排挪到一半，又确认了真插队：要么照插，要么明说没插，不能悄悄丢掉", async () => {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED }, { sleep: () => gate });
  const moving = mergeRequest(server, groupId, { wait: false, moveForward: true });
  await vi.waitFor(() => { expect(numbers(github)).toEqual([10, 13, MERGE_PR, 12]); }, SETTLE);
  const readsBefore = github.graphqlCallCount();
  const jumping = mergeRequest(server, groupId, { wait: false, jump: true, confirmJump: true });
  await vi.waitFor(() => { expect(github.graphqlCallCount()).toBeGreaterThan(readsBefore); }, SETTLE);
  release();
  mergeOutput(await moving, "move");
  const res = await jumping;
  const jumped = JSON.stringify(github.enqueueCalls()).includes("jump=true");
  expect(jumped || res.status >= 400, `HTTP ${String(res.status)}: ${res.text}`).toBe(true);
});

it("仓库没有合并队列、检查还没过完：只开了自动合并，不说已经直接合入", async () => {
  const pending = prState({ requiresMergeQueue: false, rollupState: "PENDING" });
  const armed = prState({ requiresMergeQueue: false, autoMergeEnabled: true, rollupState: "PENDING" });
  const h = await createHarness();
  const server = await bootMerge(h, { adapter: adapterFor(createFakeGithub({ beforeMerge: [pending], afterMerge: [armed] })) });
  const { groupId } = await startGroup(server);
  const out = mergeOutput(await mergeRequest(server, groupId, { wait: false, moveForward: true }), "no queue, pending");
  expect(out.status).toBe("waiting");
  expect(out["summary"]).toMatch(/no merge queue/iu);
  expect(out["summary"]).not.toMatch(/merged directly/iu);
});

it("送回时撞上限流、等了好几轮才送回：被挪那张的负责人不能被叫醒", async () => {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { h, github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED, rateLimitRemaining: 1 }, { sleep: () => gate });
  mergeOutput(await mergeRequest(server, groupId, { pr: 12, wait: false }), "PR 12 is watched");
  await morePolls(github, 2);
  const moving = mergeRequest(server, groupId, { wait: false, moveForward: true });
  await vi.waitFor(() => { expect(numbers(github)).toEqual([10, 13, MERGE_PR]); }, SETTLE);
  // 还在等限流过去；等到盯着 PR 12 的程序又看了好几轮，或者已经误报（报了就不再看）。
  const before = github.graphqlCallCount();
  await vi.waitFor(() => {
    expect(github.graphqlCallCount() >= before + 6 || entriesOfKind(h, groupId, "stuck").length > 0).toBe(true);
  }, SETTLE);
  const early = entriesOfKind(h, groupId, "stuck");
  release();
  mergeOutput(await moving, "move");
  expect(numbers(github)).toContain(12);
  expect(early, "是我们自己移出去的，不是被踢").toEqual([]);
});

it("默认（wait）带 moveForward，有一张送不回去：马上回话点名，不等到合入才说", async () => {
  const { github, server, groupId } = await bootQueueGroup({ entries: RUNNING_THEN_QUEUED, failReenqueueFor: { "12": 1000 } });
  let text = "";
  const pending = mergeRequest(server, groupId, { moveForward: true }).then((res) => { text = res.text; });
  await vi.waitFor(() => { expect(numbers(github)).toEqual([10, 13, MERGE_PR]); }, SETTLE);
  await morePolls(github, 6);
  const early = text;
  github.mutateEntries((list) => list.filter((entry) => entry.prNumber !== MERGE_PR));
  await pending;
  expect(early).toContain("#12");
});

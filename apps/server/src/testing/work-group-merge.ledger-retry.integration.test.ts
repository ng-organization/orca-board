// #1985 预写验收测试：送合并写账恰好失败一次时，不丢盯守、合入通知不叫人「再送一次」；一直写失败要报错并说清；并含守门用例。
import { WorkGroupMergesDocSchema } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import { MERGE_PR } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import {
  adapterFor,
  createQueueFakeGithub,
  runMergeCleanups,
  type QueueFakeGithub,
  type QueueScript,
} from "./work-group-merge-fake-github-test-fixture.ts";
import {
  MERGES_DOC,
  NEW_LEAD,
  bootMerge,
  entriesOfKind,
  expectRefused,
  expectWaitingTask,
  mergeOutput,
  mergeRequest,
} from "./work-group-merge-test-fixture.ts";
import { LEAD, SETTLE, createHarness, runCleanups, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await runMergeCleanups();
  await runCleanups();
});

const QUEUE: QueueScript["entries"] = [
  { prNumber: 10, state: "AWAITING_CHECKS" },
  { prNumber: 12, state: "QUEUED" },
];

const IN_QUEUE_RE = /(in\s+(the\s+)?(merge\s+)?queue|already\s+queued|已在队|已经在队|已进队|在合并队列)/iu;
const UNWATCHED_RE = /(not\s+(being\s+)?(watched|monitored|tracked)|unwatched|nobody\s+(is\s+)?watching|no\s+one\s+(is\s+)?watching|暂时没人盯|没人盯|无人盯|无人看管)/iu;
const SEND_AGAIN_RE = /(send it again|再送一次)/iu;

function interceptMergesDocWrite(
  h: Harness,
  shouldFail: (rawDoc: unknown) => boolean,
): void {
  const original = h.core.dispatch.setDoc?.bind(h.core.dispatch);
  if (original === undefined) throw new Error("the fake core has no setDoc");
  vi.spyOn(h.core.dispatch, "setDoc").mockImplementation(async (params) => {
    if (params.name === MERGES_DOC && shouldFail(params.value)) {
      throw new Error("disk full");
    }
    return original(params);
  });
}

function entrySummary(entry: Readonly<Record<string, unknown>> | undefined): string {
  const value = entry?.["summary"];
  return typeof value === "string" ? value : "";
}

function parseMergesDoc(raw: unknown) {
  return WorkGroupMergesDocSchema.safeParse(raw);
}

function isWaitingWriteFor(raw: unknown, prNumber: number, withoutMoveNote: boolean): boolean {
  const parsed = parseMergesDoc(raw);
  if (!parsed.success) return false;
  return parsed.data.tasks.some(
    (task) => task.prNumber === prNumber && task.status === "waiting" && (!withoutMoveNote || task.moveNote === undefined),
  );
}

function isLostMoveWriteFor(raw: unknown, prNumber: number): boolean {
  const parsed = parseMergesDoc(raw);
  if (!parsed.success) return false;
  return (parsed.data.moves ?? []).some((move) =>
    move.entries.some((entry) => entry.prNumber === prNumber && entry.state === "lost"),
  );
}

async function bootTrackedQueue(entries: QueueScript["entries"], extra: Omit<QueueScript, "entries"> = {}) {
  const h = await createHarness();
  const github = createQueueFakeGithub({ entries, ...extra });
  const real = adapterFor(github);
  const mergedPrs = new Set<number>();
  let sentTarget = false;
  const adapter: GithubMergeAdapter = {
    inspectPullRequestMergeState: async (params) => {
      const seen = await real.inspectPullRequestMergeState(params);
      return seen.ok && mergedPrs.has(seen.prNumber) ? { ...seen, state: "MERGED", isInMergeQueue: false } : seen;
    },
    executePullRequestMerge: async (params) => {
      const res = await real.executePullRequestMerge(params);
      if (res.ok && params.pr === MERGE_PR && params.sendBack === undefined) sentTarget = true;
      return res;
    },
  };
  const server = await bootMerge(h, { adapter });
  const { groupId } = await startGroup(server);
  return {
    h,
    github,
    server,
    groupId,
    mergedPrs,
    didSendTarget: () => sentTarget,
  };
}

function queueNumbers(github: QueueFakeGithub): readonly number[] {
  return github.entries().map((entry) => entry.prNumber);
}

function tasksForPr(h: Harness, groupId: string, prNumber: number) {
  const parsed = parseMergesDoc(h.core.readDoc(MERGES_DOC).value);
  if (!parsed.success) return [];
  return parsed.data.tasks.filter((task) => task.groupId === groupId && task.prNumber === prNumber);
}

function movesCount(h: Harness): number {
  const parsed = parseMergesDoc(h.core.readDoc(MERGES_DOC).value);
  return parsed.success ? (parsed.data.moves ?? []).length : 0;
}

describe("送进队以后认账写失败 (#1985)", () => {
  it("普通送法：认账那一笔失败一次，不重敲命令，合入后照样有人报", async () => {
    const ctx = await bootTrackedQueue([{ prNumber: 10, state: "AWAITING_CHECKS" }]);
    let failed = 0;
    interceptMergesDocWrite(ctx.h, (raw) => {
      if (!ctx.didSendTarget() || failed > 0 || !isWaitingWriteFor(raw, MERGE_PR, false)) return false;
      failed += 1;
      return true;
    });
    const res = await mergeRequest(ctx.server, ctx.groupId, { wait: false });
    expect(failed, "认账那一笔应实际失败过一次").toBe(1);
    expect(queueNumbers(ctx.github), "目标 PR 应已经在合并队列里").toContain(MERGE_PR);
    expect.soft(res.status, `不应回错叫人重敲命令：HTTP ${String(res.status)}: ${res.text.slice(0, 400)}`).toBe(200);
    await expectWaitingTask(ctx.h, ctx.groupId);
    ctx.mergedPrs.add(MERGE_PR);
    await vi.waitFor(() => {
      expect(entriesOfKind(ctx.h, ctx.groupId, "done"), "不重敲命令，合入后照样应报给负责人").toHaveLength(1);
      expect(tasksForPr(ctx.h, ctx.groupId, MERGE_PR).map((task) => task.status)).toEqual(["merged"]);
    }, SETTLE);
  });

  it("往前排：送完以后重新认账那一笔失败一次，不重敲命令，合入后照样有人报", async () => {
    const ctx = await bootTrackedQueue(QUEUE);
    let failed = 0;
    interceptMergesDocWrite(ctx.h, (raw) => {
      if (!ctx.didSendTarget() || failed > 0 || !isWaitingWriteFor(raw, MERGE_PR, true)) return false;
      failed += 1;
      return true;
    });
    const res = await mergeRequest(ctx.server, ctx.groupId, { wait: false, moveForward: true });
    expect(failed, "送完以后重新认账那一笔应实际失败过一次").toBe(1);
    expect(queueNumbers(ctx.github), "往前排后目标 PR 应已在队列里").toEqual([10, MERGE_PR, 12]);
    expect.soft(res.status, `不应回错叫人重敲命令：HTTP ${String(res.status)}: ${res.text.slice(0, 400)}`).toBe(200);
    await expectWaitingTask(ctx.h, ctx.groupId);
    ctx.mergedPrs.add(MERGE_PR);
    await vi.waitFor(() => {
      expect(entriesOfKind(ctx.h, ctx.groupId, "done"), "不重敲命令，合入后照样应报给负责人").toHaveLength(1);
      expect(tasksForPr(ctx.h, ctx.groupId, MERGE_PR).map((task) => task.status)).toEqual(["merged"]);
    }, SETTLE);
  });

  it("认账一直写失败：重试后报得出来，写明已经在队里、暂时没人盯，不静悄悄", async () => {
    const ctx = await bootTrackedQueue([{ prNumber: 10, state: "AWAITING_CHECKS" }]);
    let failed = 0;
    interceptMergesDocWrite(ctx.h, (raw) => {
      if (!ctx.didSendTarget() || !isWaitingWriteFor(raw, MERGE_PR, false)) return false;
      failed += 1;
      return true;
    });
    const res = await mergeRequest(ctx.server, ctx.groupId, { wait: false });
    expect(queueNumbers(ctx.github), "目标 PR 应已经在合并队列里").toContain(MERGE_PR);
    let reportedTexts: string[] = [];
    await vi.waitFor(() => {
      const httpError = res.status >= 400 && res.status !== 401 && res.status !== 404 ? [res.text] : [];
      const stuck = entriesOfKind(ctx.h, ctx.groupId, "stuck").map((entry) => JSON.stringify(entry));
      const wakes = ctx.h.core.sendsTo(LEAD).map((send) => send.text);
      reportedTexts = [...httpError, ...stuck, ...wakes];
      expect(reportedTexts.length, "认账一直写失败不能静悄悄").toBeGreaterThan(0);
    }, SETTLE);
    expect(failed, "重试次数用尽前应至少写试过两次").toBeGreaterThanOrEqual(2);
    const combined = reportedTexts.join("\n");
    expect(combined, `报错应写明 PR 已经在队里，实际：${combined.slice(0, 600)}`).toMatch(IN_QUEUE_RE);
    expect(combined, `报错应写明暂时没人盯，实际：${combined.slice(0, 600)}`).toMatch(UNWATCHED_RE);
  });
});

describe("标「没送回」写失败与通知措辞 (#1985)", () => {
  it("标「没送回」那一笔失败一次、后台随后自动送回成功：合入通知里没有「再送一次」", async () => {
    const ctx = await bootTrackedQueue(QUEUE, { failReenqueueFor: { "12": 2 } });
    await ctx.h.core.addTerminal(NEW_LEAD);
    const owner = await startGroup(ctx.server, NEW_LEAD);
    mergeOutput(await mergeRequest(ctx.server, owner.groupId, { pr: 12, wait: false }), "owner watches PR 12");
    let failed = 0;
    interceptMergesDocWrite(ctx.h, (raw) => {
      if (failed > 0 || !isLostMoveWriteFor(raw, 12)) return false;
      failed += 1;
      return true;
    });
    mergeOutput(await mergeRequest(ctx.server, ctx.groupId, { wait: false, moveForward: true }), "move forward");
    expect(failed, "标「没送回」那一笔应实际失败过一次").toBe(1);
    await vi.waitFor(() => {
      expect(queueNumbers(ctx.github), "后台应自动把 PR #12 送回队列").toContain(12);
      expect(movesCount(ctx.h), "挪动记录应已收尾").toBe(0);
    }, SETTLE);
    ctx.mergedPrs.add(12);
    await vi.waitFor(() => {
      expect(entriesOfKind(ctx.h, owner.groupId, "done"), "PR #12 合入后应有 done 通知").toHaveLength(1);
    }, SETTLE);
    const doneSummary = entrySummary(entriesOfKind(ctx.h, owner.groupId, "done")[0]);
    expect(doneSummary, `已经自动送回并合入，通知里不应再叫人「再送一次」：${doneSummary}`).not.toMatch(SEND_AGAIN_RE);
  });

  it("守门：真的没送回时，卡住通知里仍带「没送回」和「再送一次」", async () => {
    const ctx = await bootTrackedQueue(QUEUE, { failReenqueueFor: { "12": 1000 } });
    await ctx.h.core.addTerminal(NEW_LEAD);
    const owner = await startGroup(ctx.server, NEW_LEAD);
    mergeOutput(await mergeRequest(ctx.server, owner.groupId, { pr: 12, wait: false }), "owner watches PR 12");
    mergeOutput(await mergeRequest(ctx.server, ctx.groupId, { wait: false, moveForward: true }), "move forward");
    await vi.waitFor(() => {
      const stuck = entriesOfKind(ctx.h, owner.groupId, "stuck").map((entry) => entrySummary(entry));
      expect(stuck).toHaveLength(1);
      expect(stuck[0]).toContain("not sent back");
      expect(stuck[0]).toContain("send it again");
    }, SETTLE);
    expect(queueNumbers(ctx.github)).not.toContain(12);
  });

  it("守门：正常送进队认账没失败时，只写一次等合入账，合入后照常报 done", async () => {
    const ctx = await bootTrackedQueue([{ prNumber: 10, state: "AWAITING_CHECKS" }]);
    let waitingWrites = 0;
    interceptMergesDocWrite(ctx.h, (raw) => {
      if (ctx.didSendTarget() && isWaitingWriteFor(raw, MERGE_PR, false)) waitingWrites += 1;
      return false;
    });
    const out = mergeOutput(await mergeRequest(ctx.server, ctx.groupId, { wait: false }), "normal send");
    expect(out.status).toBe("waiting");
    expect(waitingWrites).toBe(1);
    ctx.mergedPrs.add(MERGE_PR);
    await vi.waitFor(() => {
      expect(entriesOfKind(ctx.h, ctx.groupId, "done")).toHaveLength(1);
      expect(tasksForPr(ctx.h, ctx.groupId, MERGE_PR).map((task) => task.status)).toEqual(["merged"]);
    }, SETTLE);
  });
});

it("守门：送合并命令本身拒绝非法输入（不带改动也能过）", async () => {
  const ctx = await bootTrackedQueue(QUEUE);
  const res = await mergeRequest(ctx.server, ctx.groupId, { pr: 0, wait: false });
  expectRefused(res, "pr=0");
  expect(queueNumbers(ctx.github)).toEqual([10, 12]);
});

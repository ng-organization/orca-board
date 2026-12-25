// #1377 预写验收测试：送合并可以往前排（不打断在跑的）、真插队需确认、失败补送、挪动不当被踢、限流退避。
// 只用现有假 gh（QueueFakeGithub）+ 真后台（bootMerge）+ 假 herdr-core，全部经 HTTP 或真适配器调用。
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createGithubMergeAdapter } from "../adapters/github-merge.ts";
import { MERGE_PR, MERGE_REMOTE, STALE_SHA } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import {
  adapterFor,
  createQueueFakeGithub,
  runMergeCleanups,
  type QueueFakeGithub,
  type QueueScript,
} from "./work-group-merge-fake-github-test-fixture.ts";
import {
  bootMerge,
  entriesOfKind,
  expectRefused,
  mergeRequest,
  mergeTasks,
} from "./work-group-merge-test-fixture.ts";
import { LEAD, SETTLE, createHarness, runCleanups, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runCleanups();
});

const MoveForwardOutputSchema = z.looseObject({
  status: z.string(),
  prNumber: z.number().int().positive(),
  summary: z.string(),
  movedForward: z.boolean().optional(),
  queuePosition: z.number().int().positive().nullable().optional(),
  movedPrs: z.array(z.number().int().positive()).optional(),
  movedForwardFailed: z.boolean().optional(),
  noMergeQueue: z.boolean().optional(),
  alreadyRunning: z.boolean().optional(),
});
type MoveForwardOutput = z.infer<typeof MoveForwardOutputSchema>;

function parseMoveOutput(res: { readonly status: number; readonly text: string }, label: string): MoveForwardOutput {
  expect(res.status, `${label}: HTTP ${String(res.status)}: ${res.text.slice(0, 600)}`).toBe(200);
  return parseJson(res.text, MoveForwardOutputSchema);
}

async function bootQueueGroup(script: QueueScript): Promise<{
  readonly h: Harness;
  readonly github: QueueFakeGithub;
  readonly server: Awaited<ReturnType<typeof bootMerge>>;
  readonly groupId: string;
}> {
  const h = await createHarness();
  const github = createQueueFakeGithub(script);
  const server = await bootMerge(h, { adapter: adapterFor(github) });
  const { groupId } = await startGroup(server);
  return { h, github, server, groupId };
}

function wakesForPr(h: Harness, prNumber: number): readonly string[] {
  const re = new RegExp(`(?:#|pull/)${String(prNumber)}\\b`, "u");
  return h.core.sendsTo(LEAD).map((send) => send.text).filter((text) => re.test(text));
}

async function waitMorePolls(github: QueueFakeGithub, reads = 4): Promise<void> {
  const before = github.graphqlCallCount();
  await vi.waitFor(() => {
    expect(github.graphqlCallCount(), "后台应继续轮询合并队列状态").toBeGreaterThanOrEqual(before + reads);
  }, SETTLE);
}

describe("送合并往前排（不打断在跑的）", () => {
  it("队里两张在跑、两张没开跑：带 moveForward 排在在跑后面、没开跑前面，在跑的不取消（埋错「改回真插队」必红）", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 11, state: "LOCKED" },
        { prNumber: 12, state: "QUEUED" },
        { prNumber: 13, state: "QUEUED" },
      ],
    });
    const out = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, moveForward: true }),
      "moveForward",
    );
    expect(out.status).toBe("waiting");
    expect(out.movedForward).toBe(true);
    expect(out.queuePosition).toBe(3);
    expect(out.movedPrs).toEqual([12, 13]);
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, 11, MERGE_PR, 12, 13]);
    expect(github.cancelledRuns(), "在跑的 PR 10/11 不应被取消或移出").toEqual([]);
    expect(out.summary, "输出应写明往前排过、第 3 位、挪了 12 和 13").toMatch(/往前排|moved forward|position/iu);
    expect(out.summary).toContain("3");
    expect(out.summary).toContain("12");
    expect(out.summary).toContain("13");
  });

  it("不带 moveForward：排队尾，不移出任何 PR", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 11, state: "LOCKED" },
        { prNumber: 12, state: "QUEUED" },
        { prNumber: 13, state: "QUEUED" },
      ],
    });
    const out = parseMoveOutput(await mergeRequest(server, groupId, { wait: false }), "default enqueue");
    expect(out.status).toBe("waiting");
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, 11, 12, 13, MERGE_PR]);
    expect(github.dequeueCalls()).toEqual([]);
    expect(github.cancelledRuns()).toEqual([]);
  });

  it("已经在队尾的带 moveForward 再送一次：挪到没开跑的前面，被挪的先后不变", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 11, state: "LOCKED" },
        { prNumber: 12, state: "QUEUED" },
        { prNumber: 13, state: "QUEUED" },
        { prNumber: MERGE_PR, state: "QUEUED" },
      ],
    });
    const out = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, moveForward: true }),
      "already at tail moveForward",
    );
    expect(out.status).toBe("waiting");
    expect(out.movedForward).toBe(true);
    expect(out.queuePosition).toBe(3);
    expect(out.movedPrs).toEqual([12, 13]);
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, 11, MERGE_PR, 12, 13]);
    expect(github.cancelledRuns()).toEqual([]);
  });

  it("自己已经在跑检查：不动，并说明", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: MERGE_PR, state: "AWAITING_CHECKS" },
        { prNumber: 12, state: "QUEUED" },
      ],
    });
    const out = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, moveForward: true }),
      "already running",
    );
    expect(out.alreadyRunning).toBe(true);
    expect(out.queuePosition).toBe(2);
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, MERGE_PR, 12]);
    expect(github.dequeueCalls()).toEqual([]);
    expect(out.summary, "输出应说明自己已在跑检查所以未移动").toMatch(/running|在跑|已开始/iu);
  });

  it("挪到一半前面有一张正好开跑：跳过它，接着挪后面的", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 12, state: "QUEUED" },
        { prNumber: 13, state: "QUEUED" },
        { prNumber: 14, state: "QUEUED" },
      ],
      startRunningOnDequeue: { "12": 13 },
    });
    const out = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, moveForward: true }),
      "skip newly running",
    );
    expect(github.cancelledRuns(), "刚刚开跑的 PR 13 不应被取消").toEqual([]);
    expect(out.movedPrs).toEqual([12, 14]);
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, 13, MERGE_PR, 12, 14]);
  });

  it("送回那一步失败：补送到队尾，最后还在队里，输出写明没排成（埋错「去掉失败后的补送」必红）", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 12, state: "QUEUED" },
        { prNumber: 13, state: "QUEUED" },
      ],
      failReenqueueFor: { "12": 1 },
    });
    const out = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, moveForward: true }),
      "reenqueue failure fallback",
    );
    expect(github.entries().map((e) => e.prNumber), "PR 12 补送后必须还在队里").toContain(12);
    expect(out.movedForwardFailed).toBe(true);
    expect(out.summary, "输出应写明没排成").toMatch(/没排成|failed|could not/iu);
  });

  it("送之前提交号变了：不送，也不挪动队里任何 PR", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 12, state: "QUEUED" },
      ],
    });
    const res = await mergeRequest(server, groupId, { wait: false, moveForward: true, headCommit: STALE_SHA });
    expectRefused(res, "head 提交号变了");
    expect(github.mergeCalls()).toEqual([]);
    expect(github.dequeueCalls()).toEqual([]);
    expect(github.enqueueCalls()).toEqual([]);
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, 12]);
  });

  it("仓库没有合并队列：照常合入，写明没有队可排", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [],
      requiresMergeQueue: false,
    });
    const out = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, moveForward: true }),
      "no merge queue",
    );
    expect(out.status).toBe("merged");
    expect(out.noMergeQueue).toBe(true);
    expect(out.summary, "输出应写明没有队可排").toMatch(/没有.*队|no merge queue/iu);
    expect(github.mergeCalls()).toHaveLength(1);
    expect(github.dequeueCalls()).toEqual([]);
  });
});

describe("真插队与挪动不误报", () => {
  it("真插队是单独选项：没确认不执行并写明会打断哪几张；确认后才执行", async () => {
    const { github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 11, state: "LOCKED" },
        { prNumber: 12, state: "QUEUED" },
      ],
    });
    const unconfirmed = await mergeRequest(server, groupId, { wait: false, jump: true });
    expectRefused(unconfirmed, "真插队未确认");
    expect(unconfirmed.text, "未确认提示应写明会打断 PR 10 和 11").toContain("10");
    expect(unconfirmed.text).toContain("11");
    expect(github.enqueueCalls()).toEqual([]);
    expect(github.mergeCalls()).toEqual([]);
    expect(github.cancelledRuns()).toEqual([]);

    const confirmed = parseMoveOutput(
      await mergeRequest(server, groupId, { wait: false, jump: true, confirmJump: true }),
      "confirmed jump",
    );
    expect(confirmed.status).toBe("waiting");
    expect(github.cancelledRuns(), "确认真插队后会打断在跑的 PR 10/11").toEqual(expect.arrayContaining([10, 11]));
    expect(github.entries()[0]?.prNumber).toBe(MERGE_PR);
  });

  it("被挪动暂时离开队列一轮后回到队里：盯合并的不能叫醒负责人（埋错「把挪动当成被踢」必红）", async () => {
    const { h, github, server, groupId } = await bootQueueGroup({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: MERGE_PR, state: "QUEUED" },
      ],
    });
    const first = parseMoveOutput(await mergeRequest(server, groupId, { wait: false }), "enqueue PR 42");
    expect(first.status).toBe("waiting");
    await waitMorePolls(github, 2);
    expect(wakesForPr(h, MERGE_PR)).toEqual([]);

    // 模拟被挪出队一轮，马上送回队尾
    github.mutateEntries((list) => list.filter((e) => e.prNumber !== MERGE_PR));
    await waitMorePolls(github, 1);
    github.mutateEntries((list) => [...list, { prNumber: MERGE_PR, position: list.length + 1, state: "QUEUED" }]);
    await waitMorePolls(github, 4);

    expect(entriesOfKind(h, groupId, "stuck"), "过一轮回到队里不应记为 stuck/被踢").toEqual([]);
    expect(wakesForPr(h, MERGE_PR), "不应因为挪动这一轮离开队列而叫醒负责人").toEqual([]);
    expect(mergeTasks(h, groupId).map((task) => task["status"])).toEqual(["waiting"]);
  });
});

describe("限流退避与间隔控制", () => {
  it("每张之间调用 sleep 歇一歇，撞上限流等一等再送回（测试里可把间隔调小）", async () => {
    const sleeps: number[] = [];
    const github = createQueueFakeGithub({
      entries: [
        { prNumber: 10, state: "AWAITING_CHECKS" },
        { prNumber: 12, state: "QUEUED" },
        { prNumber: 13, state: "QUEUED" },
      ],
      rateLimitRemaining: 1,
    });
    const adapter = createGithubMergeAdapter({
      ghCommand: github.command,
      timeoutMs: 4_000,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      ...({ moveForwardDelayMs: 5, rateLimitBackoffMs: 12 } as Record<string, unknown>),
    });
    const params: Record<string, unknown> = {
      remote: MERGE_REMOTE,
      pr: MERGE_PR,
      retryAttempts: 3,
      retryBackoffSeconds: 0.01,
      moveForward: true,
    };
    const res = await github.track(
      adapter.executePullRequestMerge(params as unknown as Parameters<typeof adapter.executePullRequestMerge>[0]),
    );
    expect(res.ok).toBe(true);
    expect(github.entries().map((e) => e.prNumber)).toEqual([10, MERGE_PR, 12, 13]);
    expect(sleeps, "应有每张之间的间隔等待和限流退避等待").toContain(5);
    expect(sleeps).toContain(12);
  });
});

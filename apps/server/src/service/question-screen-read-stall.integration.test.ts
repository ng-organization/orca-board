import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  parseJson,
} from "@orca-board/contract";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  withObservedBoard,
  type ObservedBoard,
} from "../board-observed-question-keys-test-fixture.ts";
import {
  HandStartedClaude,
  answerAs,
  askCall,
  bashCall,
  pullAllCards,
  type ShownCard,
} from "../testing/stale-question-card-test-fixture.ts";

// 读屏卡住时不拖住整块看板：只通过真实接口与假终端的调用记录观察外部行为，不绑死具体实现方式。

const STALL_PULL_CAP_MS = 2_000;
const OTHER_READY_LIMIT_MS = 1_000;

const BUILD = bashCall("toolu_build", "pnpm run build", "构建整个工作区");
const DEPLOY = bashCall("toolu_deploy", "pnpm run deploy", "发布到测试环境");
const ASK_CHOICE = askCall("toolu_choice", {
  intro: "下一步需要确认。",
  header: "清理缓存",
  question: "可以继续吗？",
  options: [
    { label: "先停下", description: "什么都不做" },
    { label: "继续", description: "只清本机缓存" },
  ],
});

const ALLOW = { kind: "approval", decision: "allow" } as const;
const DENY = { kind: "approval", decision: "deny" } as const;

const ListCardSchema = z.looseObject({
  id: z.string(),
  agentId: z.string().nullable(),
  kind: z.string(),
  answerableOnBoard: z.boolean(),
  observedFallbackScreen: z.string().nullable().optional(),
  approval: z
    .looseObject({
      toolName: z.string().optional(),
      summary: z.string().nullable().optional(),
      command: z.string().nullable().optional(),
      inputPreview: z.string().nullable().optional(),
    })
    .optional(),
});
type ListCard = z.infer<typeof ListCardSchema>;

const ListReplySchema = z.object({
  questions: z.array(ListCardSchema),
});

const ScreenReplySchema = z.object({
  content: z.string(),
  incomplete: z.boolean(),
});

const ReadParamsSchema = z.object({
  terminal: z.string(),
});

function matchesTerminal(rawTarget: unknown, ai: HandStartedClaude): boolean {
  if (typeof rawTarget !== "string") return false;
  return (
    rawTarget === ai.spec.address ||
    rawTarget === ai.spec.name ||
    rawTarget.endsWith(`/${ai.spec.address}`)
  );
}

interface StalledReads {
  readonly readCount: () => number;
  readonly releaseAll: () => void;
}

/** 拦截目标 AI 的每次 terminal.read 并一直挂起，直到 releaseAll；其他终端照常立刻返回画面。 */
function stallScreenReads(
  board: ObservedBoard,
  ais: readonly HandStartedClaude[],
  stalled: HandStartedClaude,
): StalledReads {
  const pending: (() => void)[] = [];
  let count = 0;
  let released = false;
  board.herdr.setHandler("terminal.read", async (raw) => {
    const { terminal } = ReadParamsSchema.parse(raw);
    const hit = ais.find((ai) => matchesTerminal(terminal, ai));
    if (hit === undefined) {
      throw Object.assign(new Error("not_found"), { code: -32000, data: { kind: "not_found" } });
    }
    if (hit === stalled) {
      count += 1;
      if (!released) {
        const gate = Promise.withResolvers<undefined>();
        pending.push(() => {
          gate.resolve(undefined);
        });
        await gate.promise;
      }
    }
    return { text: board.core.screenText(hit.spec.address), complete: true, how: "screen", why: null };
  });
  return {
    readCount: () => count,
    releaseAll: () => {
      released = true;
      for (const resolve of pending.splice(0)) resolve();
    },
  };
}

type TimedGetResult<T> =
  | { readonly ok: true; readonly status: number; readonly elapsedMs: number; readonly body: T }
  | { readonly ok: false; readonly timedOut: true; readonly elapsedMs: number };

async function getJsonWithin<T>(
  board: ObservedBoard,
  path: string,
  schema: z.ZodType<T>,
  capMs: number,
): Promise<TimedGetResult<T>> {
  const signal = AbortSignal.timeout(capMs);
  const startedAt = performance.now();
  try {
    const res = await fetch(`${board.server.baseUrl}${API_PREFIX}${path}`, {
      method: "GET",
      headers: {
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        authorization: `Bearer ${board.boardToken}`,
      },
      signal,
    });
    const text = await res.text();
    const elapsedMs = performance.now() - startedAt;
    if (!res.ok) {
      throw new Error(`GET ${path} failed with status ${String(res.status)}: ${text}`);
    }
    return { ok: true, status: res.status, elapsedMs, body: parseJson(text, schema) };
  } catch (err: unknown) {
    const elapsedMs = performance.now() - startedAt;
    if (signal.aborted) {
      return { ok: false, timedOut: true, elapsedMs };
    }
    throw err;
  }
}

function cardShowsCommand(card: ListCard | undefined, command: string): boolean {
  return (
    (card?.approval?.command ?? "").includes(command) ||
    (card?.approval?.inputPreview ?? "").includes(command)
  );
}

function terminalCallsFor(board: ObservedBoard, ai: HandStartedClaude): readonly string[] {
  return board.core
    .calls()
    .filter(
      (call) =>
        (call.method === "terminal.read" || call.method === "terminal.keys") &&
        matchesTerminal(call.params["terminal"], ai),
    )
    .map((call) => call.method);
}

async function prepareAis(
  board: ObservedBoard,
  ais: readonly HandStartedClaude[],
): Promise<readonly ShownCard[]> {
  for (const ai of ais) {
    await ai.stopNoticed(board);
  }
  return pullAllCards(board);
}

describe("第 1 条：一个 AI 的读屏卡住时，别的 AI 的题和画面不受影响", () => {
  it("第 1 条：排在前面的 AI 读屏一直卡住时，第一次和紧跟着的第二次拉题都在 1 秒内拿到后面 AI 的题", async () => {
    const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_001, recorded: false }, BUILD);
    const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_002, recorded: false }, DEPLOY);
    await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
      const baseline = await prepareAis(board, [stuck, healthy]);
      expect(baseline.find((c) => c.agentId === healthy.agentId)?.answerableOnBoard).toBe(true);

      const stalled = stallScreenReads(board, [stuck, healthy], stuck);
      try {
        const first = await getJsonWithin(board, "/questions", ListReplySchema, STALL_PULL_CAP_MS);
        expect(first.ok, `第一次拉题卡住（耗时 ${String(Math.round(first.elapsedMs))}ms）`).toBe(true);
        if (!first.ok) return;
        expect(first.elapsedMs, "第一次拉题必须在 1 秒内返回").toBeLessThan(OTHER_READY_LIMIT_MS);
        const firstHealthy = first.body.questions.find((c) => c.agentId === healthy.agentId);
        expect(firstHealthy?.answerableOnBoard).toBe(true);
        expect(cardShowsCommand(firstHealthy, "pnpm run deploy")).toBe(true);

        const second = await getJsonWithin(board, "/questions", ListReplySchema, STALL_PULL_CAP_MS);
        expect(second.ok, `第二次拉题卡住（耗时 ${String(Math.round(second.elapsedMs))}ms）`).toBe(true);
        if (!second.ok) return;
        expect(second.elapsedMs, "紧跟着的第二次拉题必须在 1 秒内返回").toBeLessThan(OTHER_READY_LIMIT_MS);
        const secondHealthy = second.body.questions.find((c) => c.agentId === healthy.agentId);
        expect(secondHealthy?.answerableOnBoard).toBe(true);
        expect(cardShowsCommand(secondHealthy, "pnpm run deploy")).toBe(true);
      } finally {
        stalled.releaseAll();
      }
    });
  });

  it("第 1 条：一个 AI 的读屏正在卡住时，看另一个终端的画面也在 1 秒内返回", async () => {
    const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_003, recorded: false }, BUILD);
    const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_004, recorded: false }, DEPLOY);
    await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
      await prepareAis(board, [stuck, healthy]);

      const stalled = stallScreenReads(board, [stuck, healthy], stuck);
      const pendingList = getJsonWithin(board, "/questions", ListReplySchema, STALL_PULL_CAP_MS);
      try {
        await vi.waitFor(
          () => {
            if (stalled.readCount() < 1) throw new Error("stuck read has not started yet");
          },
          { timeout: 1_500, interval: 10 },
        );

        const screenPath = `/terminals/${encodeURIComponent(healthy.agentId)}/screen`;
        const screen = await getJsonWithin(board, screenPath, ScreenReplySchema, STALL_PULL_CAP_MS);
        expect(screen.ok, `看别的终端画面卡住（耗时 ${String(Math.round(screen.elapsedMs))}ms）`).toBe(true);
        if (!screen.ok) return;
        expect(screen.elapsedMs, "看别的终端画面必须在 1 秒内返回").toBeLessThan(OTHER_READY_LIMIT_MS);
        expect(screen.body.content).toContain("pnpm run deploy");
      } finally {
        stalled.releaseAll();
        await pendingList;
      }
    });
  });
});

describe("第 2 条：卡住的那个到了时限，如实说没读到，不当成没有题", () => {
  it("第 2 条：批准卡读屏一直卡住时，卡住的 AI 仍留在列表里，标明不可点且没读到", async () => {
    const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_005, recorded: false }, BUILD);
    const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_006, recorded: false }, DEPLOY);
    await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
      await prepareAis(board, [stuck, healthy]);

      const stalled = stallScreenReads(board, [stuck, healthy], stuck);
      try {
        const res = await getJsonWithin(board, "/questions", ListReplySchema, STALL_PULL_CAP_MS);
        expect(res.ok, `拉题卡住（耗时 ${String(Math.round(res.elapsedMs))}ms）`).toBe(true);
        if (!res.ok) return;
        expect(res.elapsedMs).toBeLessThan(OTHER_READY_LIMIT_MS);
        const stuckCard = res.body.questions.find((c) => c.agentId === stuck.agentId);
        expect(stuckCard, "卡住的 AI 不能被当成没有题").toBeDefined();
        expect(stuckCard?.answerableOnBoard).toBe(false);
        expect(stuckCard?.approval?.summary).toBe("screen-unavailable");
        expect(stuckCard?.observedFallbackScreen ?? null).toBeNull();
      } finally {
        stalled.releaseAll();
      }
    });
  });

  it("第 2 条：选择题读屏一直卡住时，卡住的 AI 仍留在列表里且不拖住别的 AI", async () => {
    const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_007, recorded: false }, ASK_CHOICE);
    const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_008, recorded: false }, DEPLOY);
    await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
      await prepareAis(board, [stuck, healthy]);

      const stalled = stallScreenReads(board, [stuck, healthy], stuck);
      try {
        const res = await getJsonWithin(board, "/questions", ListReplySchema, STALL_PULL_CAP_MS);
        expect(res.ok, `拉题卡住（耗时 ${String(Math.round(res.elapsedMs))}ms）`).toBe(true);
        if (!res.ok) return;
        expect(res.elapsedMs).toBeLessThan(OTHER_READY_LIMIT_MS);
        const healthyCard = res.body.questions.find((c) => c.agentId === healthy.agentId);
        expect(healthyCard?.answerableOnBoard).toBe(true);
        const stuckCard = res.body.questions.find((c) => c.agentId === stuck.agentId);
        expect(stuckCard, "卡住的 AI 不能被当成没有题").toBeDefined();
        expect(stuckCard?.answerableOnBoard).toBe(false);
        expect(stuckCard?.observedFallbackScreen ?? null).toBeNull();
      } finally {
        stalled.releaseAll();
      }
    });
  });
});

describe("第 3 条：发给同一个终端的按键和读屏，先后照旧不乱", () => {
  it("第 3 条：点拒绝时，同一个终端先读屏核对、再发按键、再读屏确认，且选中「拒绝」", async () => {
    const ai = new HandStartedClaude({ address: "t2", name: "claude-order", pid: 160_009, recorded: false }, BUILD);
    await withObservedBoard([ai.spec], "", async (board) => {
      const cards = await prepareAis(board, [ai]);
      const card = cards.find((c) => c.agentId === ai.agentId);
      expect(card?.answerableOnBoard).toBe(true);
      if (card === undefined) return;

      const mark = board.core.calls().length;
      const reply = await answerAs(board, card, DENY);
      expect(reply.status).toBe(200);

      const seq = board.core
        .calls()
        .slice(mark)
        .filter(
          (call) =>
            (call.method === "terminal.read" || call.method === "terminal.keys") &&
            matchesTerminal(call.params["terminal"], ai),
        )
        .map((call) => call.method);
      const firstKeys = seq.indexOf("terminal.keys");
      expect(firstKeys, "按键前必须先读屏核对").toBeGreaterThan(0);
      expect(seq.slice(0, firstKeys)).toContain("terminal.read");
      expect(seq.slice(firstKeys + 1), "按键后必须再读屏确认").toContain("terminal.read");
      expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "No", freeText: false });
    });
  });

  it("第 3 条：同时提交两次同一个终端的答案，按键只发一次且前后仍有读屏", async () => {
    const ai = new HandStartedClaude({ address: "t2", name: "claude-concurrent", pid: 160_010, recorded: false }, BUILD);
    await withObservedBoard([ai.spec], "", async (board) => {
      const cards = await prepareAis(board, [ai]);
      const card = cards.find((c) => c.agentId === ai.agentId);
      expect(card?.answerableOnBoard).toBe(true);
      if (card === undefined) return;

      const beforeLen = terminalCallsFor(board, ai).length;
      const [r1, r2] = await Promise.all([answerAs(board, card, ALLOW), answerAs(board, card, ALLOW)]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses[0]).toBe(200);
      expect(statuses[1]).toBeGreaterThanOrEqual(400);

      const seq = terminalCallsFor(board, ai).slice(beforeLen);
      const keysIndices = seq.flatMap((m, i) => (m === "terminal.keys" ? [i] : []));
      expect(keysIndices).toHaveLength(1);
      const keysAt = keysIndices[0] ?? -1;
      expect(keysAt).toBeGreaterThan(0);
      expect(seq.slice(keysAt + 1)).toContain("terminal.read");
      expect(board.core.outcome(ai.spec.address)).toEqual({ index: 0, label: "Yes", freeText: false });
    });
  });
});

describe("第 4 条：没有卡住时，拉题的快慢跟改之前一样", () => {
  it("第 4 条：三个 AI 都要读屏但都不卡住时，连续拉题每次都在 1 秒内全部返回", async () => {
    const ais = [
      new HandStartedClaude({ address: "t2", name: "claude-fast-a", pid: 160_011, recorded: false }, BUILD),
      new HandStartedClaude({ address: "t3", name: "claude-fast-b", pid: 160_012, recorded: false }, DEPLOY),
      new HandStartedClaude({ address: "t4", name: "claude-fast-c", pid: 160_013, recorded: false }, ASK_CHOICE),
    ];
    await withObservedBoard(ais.map((ai) => ai.spec), "", async (board) => {
      const warm = await prepareAis(board, ais);
      expect(warm.filter((c) => c.answerableOnBoard)).toHaveLength(3);

      for (let round = 0; round < 3; round += 1) {
        const res = await getJsonWithin(board, "/questions", ListReplySchema, STALL_PULL_CAP_MS);
        expect(res.ok, `第 ${String(round + 1)} 次拉题超时`).toBe(true);
        if (!res.ok) return;
        expect(res.elapsedMs, `第 ${String(round + 1)} 次拉题耗时过高`).toBeLessThan(OTHER_READY_LIMIT_MS);
        for (const ai of ais) {
          const card = res.body.questions.find((c) => c.agentId === ai.agentId);
          expect(card?.answerableOnBoard).toBe(true);
        }
      }
    });
  });
});

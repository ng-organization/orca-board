// #1588 谁发起读屏谁一条队：哪一种用途丢了一次读屏，别的用途发起的读屏都照常。
import { API_PREFIX, AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, TerminalIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { ScreenReadLane } from "../adapters/herdr-types.ts";
import { withObservedBoard, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { runDeviceRevokeCleanups } from "../device-revoke-test-fixture.ts";
import {
  HandStartedClaude, answerAs, askCall, bashCall, pullAllCards, pullCard, type ShownCard,
} from "../testing/stale-question-card-test-fixture.ts";
import { answerReadsAfter, readyToPress } from "./question-slow-screen-test-fixture.ts";

/** 丢了的读屏 10 秒才断；别处的读屏不许跟着它等。 */
const NOT_HELD_BACK_MS = 2_000;
const BUILD = bashCall("toolu_build", "pnpm run build", "构建整个工作区");
const CHOICE = askCall("toolu_choice", {
  intro: "下一步需要确认。",
  header: "清理缓存",
  question: "可以继续吗？",
  options: [{ label: "先停下", description: "什么都不做" }, { label: "继续", description: "只清本机缓存" }],
});

afterEach(async () => {
  try {
    await runDeviceRevokeCleanups();
  } finally {
    vi.restoreAllMocks();
  }
});

interface Scene {
  readonly board: ObservedBoard;
  readonly approving: HandStartedClaude;
  readonly choosing: HandStartedClaude;
  readonly choice: ShownCard;
}

/** 一处发起读屏的地方：它会用到哪几种用途，以及照常时应该看到什么。 */
interface Reader {
  readonly lanes: readonly ScreenReadLane[];
  readonly worksAsUsual: (scene: Scene) => Promise<void>;
}

const READERS: readonly Reader[] = [
  {
    lanes: ["view"],
    worksAsUsual: async ({ board, approving }) => {
      const res = await fetch(`${board.server.baseUrl}${API_PREFIX}/terminals/${encodeURIComponent(approving.agentId)}/screen?lines=0`, {
        headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${board.boardToken}` },
      });
      await res.text();
      expect(res.status).toBe(200);
    },
  },
  {
    lanes: ["pull"],
    worksAsUsual: async ({ board }) => {
      const cards = await pullAllCards(board);
      expect(cards.map((card) => card.answerableOnBoard)).toEqual([true, true]);
    },
  },
  {
    lanes: ["lookup"],
    worksAsUsual: async ({ board, approving }) => {
      expect(await board.server.questionService.readPendingQuestionIdForAgent(AgentIdSchema.parse(approving.agentId))).not.toBeNull();
    },
  },
  {
    // 没画完的批准框先由一次拉题看到，之后归后台重读。
    lanes: ["pull", "reread"],
    worksAsUsual: async ({ board, approving }) => {
      const whole = board.core.screenText(approving.spec.address);
      board.core.setScreen(approving.spec.address, { kind: "text", text: whole.slice(0, whole.indexOf("╌\n") + 2) });
      expect((await pullCard(board, approving.agentId))?.approval?.["summary"]).toBe("unreadable");
      const notices = vi.spyOn(board.server.boardService, "notifyQuestionsChanged");
      board.core.setScreen(approving.spec.address, { kind: "text", text: whole });
      await vi.waitFor(() => { expect(notices).toHaveBeenCalled(); }, { timeout: NOT_HELD_BACK_MS, interval: 10 });
    },
  },
  {
    lanes: ["recheck", "press"],
    worksAsUsual: async ({ board, choosing, choice }) => {
      const reply = await answerAs(board, choice, { kind: "ask_user", answers: [{ question: "可以继续吗？", selectedLabels: ["继续"] }] });
      expect(reply.status, reply.text).toBe(200);
      expect(board.core.outcome(choosing.spec.address)).toEqual({ index: 1, label: "继续", freeText: false });
    },
  },
];

/** 添了新用途，这张表不补就编译不过。 */
const EVERY_LANE: Readonly<Record<ScreenReadLane, number>> = {
  view: 160_061, pull: 160_063, lookup: 160_065, reread: 160_067, recheck: 160_069, press: 160_071,
};
const isLane = (value: string): value is ScreenReadLane => Object.hasOwn(EVERY_LANE, value);
const CASES = Object.keys(EVERY_LANE).filter(isLane).map((lost) => ({ lost, pid: EVERY_LANE[lost] }));

it.each(CASES)("$lost 这种用途丢了一次读屏：别的用途发起的读屏照常", async ({ lost, pid }) => {
  const approving = new HandStartedClaude({ address: "t2", name: "claude-lane-approve", pid, recorded: false }, BUILD);
  const choosing = new HandStartedClaude({ address: "t3", name: "claude-lane-choice", pid: pid + 1, recorded: false }, CHOICE);
  await withObservedBoard([approving.spec, choosing.spec], "", async (board) => {
    const [, choice] = await readyToPress(board, [approving, choosing]);
    if (choice === undefined) throw new Error(`no card settled for ${choosing.agentId}`);
    const scene: Scene = { board, approving, choosing, choice };
    const reads = answerReadsAfter(board, [approving, choosing], ({ nth }) => (nth === 1 ? null : 0));
    // 丢了的这两次不等它们；测试结束后台关掉时它们自己会断。
    const ended = vi.fn<(outcome: unknown) => void>();
    for (const ai of [approving, choosing]) {
      board.server.boardService
        .readTerminalScreen(TerminalIdSchema.parse(ai.agentId), undefined, { lane: lost })
        .then(ended, ended);
    }
    await vi.waitFor(() => { expect(reads()).toBe(2); }, { timeout: 1_000, interval: 5 });

    for (const reader of READERS.filter((candidate) => !candidate.lanes.includes(lost))) {
      const startedAt = performance.now();
      await reader.worksAsUsual(scene);
      expect(performance.now() - startedAt, reader.lanes.join("+")).toBeLessThan(NOT_HELD_BACK_MS);
    }
  });
});

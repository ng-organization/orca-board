// #1588 读屏只是慢、没卡死（比拉题肯等的 0.5 秒久，比读屏本来的 10 秒短）时，点选项和题卡都要照旧能用。
import { afterEach, expect, it, vi } from "vitest";
import { withObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { SseProbe, runDeviceRevokeCleanups } from "../device-revoke-test-fixture.ts";
import {
  HandStartedClaude, answerAs, askCall, bashCall, pullAllCards, pullCard, pullUntil,
} from "../testing/stale-question-card-test-fixture.ts";
import { answerReadsAfter } from "./question-slow-screen-test-fixture.ts";

const SLOW_MS = 700;
const BUILD = bashCall("toolu_build", "pnpm run build", "构建整个工作区");
const DEPLOY = bashCall("toolu_deploy", "pnpm run deploy", "发布到测试环境");
const CHOICE = askCall("toolu_choice", {
  intro: "下一步需要确认。",
  header: "清理缓存",
  question: "可以继续吗？",
  options: [
    { label: "先停下", description: "什么都不做" },
    { label: "继续", description: "只清本机缓存" },
  ],
});

afterEach(runDeviceRevokeCleanups);

it("点「拒绝」的同时看板在拉题：键按下去了，就不能因为拉题那次读屏到点而报没按成", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-slow", pid: 160_021, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    const card = await pullUntil(board, ai.agentId);
    const reads = answerReadsAfter(board, [ai], () => SLOW_MS);

    const answering = answerAs(board, card, { kind: "approval", decision: "deny" });
    await vi.waitFor(() => { expect(reads()).toBe(1); }, { timeout: 2_000, interval: 5 });
    const [reply] = await Promise.all([answering, pullCard(board, ai.agentId)]);

    expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "No", freeText: false });
    expect(reply.status, reply.text).toBe(200);
  });
});

it("读屏只慢了一次：看板照着后台的通知拉题，批准卡和选择题最后都要能点，不能一直停在「没读到」", async () => {
  const ais = [
    new HandStartedClaude({ address: "t2", name: "claude-blip-approve", pid: 160_022, recorded: false }, BUILD),
    new HandStartedClaude({ address: "t3", name: "claude-blip-choice", pid: 160_023, recorded: false }, CHOICE),
  ];
  await withObservedBoard(ais.map(({ spec }) => spec), "", async (board) => {
    for (const ai of ais) await ai.stopNoticed(board);
    answerReadsAfter(board, ais, ({ nth }) => (nth === 1 ? SLOW_MS : 0));
    const events = new SseProbe(board.server.baseUrl, "/events", board.boardToken);
    await events.waitFor(() => events.rawText.length > 0, 3_000, "first event");

    const notices = (): number => events.rawText.split("questions_changed").length;
    const answerable = async (): Promise<readonly string[]> =>
      (await pullAllCards(board)).filter((card) => card.answerableOnBoard).map((card) => card.agentId ?? "").sort();
    let pulledAt = notices();
    let shown = await answerable();
    await vi.waitFor(async () => {
      const heard = notices();
      if (heard > pulledAt) {
        pulledAt = heard;
        shown = await answerable();
      }
      expect(shown).toEqual(ais.map(({ agentId }) => agentId));
    }, { timeout: 3_000, interval: 20 });
  });
});

it("两个 AI 同时卡住：别的 AI 的题照样 1 秒内拉出来，卡住的批准卡和选择题都写明没读到", async () => {
  const stuckApproval = new HandStartedClaude({ address: "t2", name: "claude-stuck-approve", pid: 160_024, recorded: false }, BUILD);
  const stuckChoice = new HandStartedClaude({ address: "t3", name: "claude-stuck-choice", pid: 160_025, recorded: false }, CHOICE);
  const healthy = new HandStartedClaude({ address: "t4", name: "claude-healthy", pid: 160_026, recorded: false }, DEPLOY);
  const ais = [stuckApproval, stuckChoice, healthy];
  await withObservedBoard(ais.map(({ spec }) => spec), "", async (board) => {
    for (const ai of ais) await ai.stopNoticed(board);
    answerReadsAfter(board, ais, ({ ai }) => (ai === healthy ? 0 : null));

    const startedAt = performance.now();
    const cards = await pullAllCards(board);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    const shown = ais.map(({ agentId }) => {
      const card = cards.find((candidate) => candidate.agentId === agentId);
      return { answerable: card?.answerableOnBoard, unread: card?.approval?.["summary"] === "screen-unavailable" };
    });
    expect(shown).toEqual([
      { answerable: false, unread: true },
      { answerable: false, unread: true },
      { answerable: true, unread: false },
    ]);
  });
});

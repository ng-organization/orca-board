import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { askStatusText, observeHandStartedClaude, type AskTruth, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

// After the keys are pressed the screen may stop reading as a complete card while the card is still open. The board
// must then say the answer did not arrive and keep the card. Screens are the recorded ones; edited ones say so.

const TARGET: AskTruth = {
  question: "这次修复要合到哪个分支（main 还是 release）？",
  labels: ["main（主干）", "release-2026-12", "先不合，开草稿 PR"],
};
const README: AskTruth = {
  question: "要不要顺手把 README 里过期的安装步骤一起改掉？",
  labels: ["一起改，放进同一个 PR，评审的人一次看完就行", "不改"],
};
const single = claudeScreen("single");
const wrapped = claudeScreen("wrapped-label-narrow");
const steps = claudeScreen("steps-target");

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

async function showCard(truth: AskTruth, screens: readonly string[]): Promise<{ readonly ask: ObservedAsk; readonly card: PendingQuestion }> {
  const ask = observeHandStartedClaude({ screens, statusText: askStatusText(truth) });
  opened.push(ask);
  const card = await ask.list();
  if (card?.kind !== "ask_user" || !card.answerableOnBoard) throw new Error("前提不成立：看板没把屏幕上这张卡列成能点的");
  return { ask, card };
}

function clickSecond(ask: ObservedAsk, card: PendingQuestion) {
  const item = card.askUser?.items[0];
  return ask.answer(card.id, { kind: "ask_user", answers: [{ question: item?.question ?? "", selectedLabels: [item?.options[1]?.label ?? ""] }] });
}

const STILL_OPEN = [
  { name: "有人同时在终端里打了半句字", truth: TARGET, before: single, after: claudeScreen("typed-draft") },
  { name: "改动：光标没画出来", truth: TARGET, before: single, after: single.replace("❯ 1.", "  1.") },
  { name: "改动：底部说明变了", truth: TARGET, before: single, after: single.replace("enter to select", "enter to submit") },
  { name: "改动：选项折了行，又打了半句字", truth: README, before: wrapped, after: wrapped.replace("3. Type something else", "3. hi") },
  { name: "改动：几道题的卡，光标没画出来", truth: TARGET, before: steps, after: steps.replace("❯ 1.", "  1.") },
];

it.each(STILL_OPEN)("按完键卡还开着、只是读不全（$name）：报没答上；画面恢复后还是原来那张，能点", async ({ truth, before, after }) => {
  const { ask, card } = await showCard(truth, [before, after]);
  expect(await clickSecond(ask, card)).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_unchanged_after_keys" });
  ask.terminal.show(before, claudeScreen("single-answered"));
  const again = await ask.list();
  expect({ id: again?.id, answerableOnBoard: again?.answerableOnBoard }).toEqual({ id: card.id, answerableOnBoard: true });
  expect(await clickSecond(ask, card)).toMatchObject({ ok: true });
});

it.each([
  { name: "单题答完", before: single, after: claudeScreen("single-answered") },
  { name: "几道题的卡翻到下一题", before: steps, after: claudeScreen("steps-channels") },
])("真答掉了就照样算答上（$name）", async ({ before, after }) => {
  const { ask, card } = await showCard(TARGET, [before, after]);
  expect(await clickSecond(ask, card)).toMatchObject({ ok: true });
});

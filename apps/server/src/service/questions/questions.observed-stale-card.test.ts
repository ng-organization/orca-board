import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { askStatusText, observeHandStartedClaude, type AskTruth, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

// 从屏幕认出来的卡，点下去之前屏幕变了怎么办。标准见 #1406 负责人的评论，这里管第 3 条（按之前再读一次屏幕核对）
// 和第 4 条（不会按到旧的那张）。每条都先确认这张卡本来能点，再把屏幕换掉，看一个键都没按。
// 画面是真 Claude Code 2.1.356 屏幕上录的（claude-screens/）；第 3 条的画面是在录的那张上只改一处。

const TARGET: AskTruth = {
  question: "这次修复要合到哪个分支（main 还是 release）？",
  labels: ["main（主干）", "release-2026-12", "先不合，开草稿 PR"],
};
const OTHER_LABELS = ["hotfix/12-23", "release-2026-12", "main（主干）"];
const LATER = "2026-12-23T09:17:44.000Z";
const single = claudeScreen("single");

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

/** 看板上已经显示、能点的那张单题卡。 */
async function showSingleCard(): Promise<{ readonly ask: ObservedAsk; readonly card: PendingQuestion }> {
  const ask = observeHandStartedClaude({ screens: [single, claudeScreen("single-answered")], statusText: askStatusText(TARGET) });
  opened.push(ask);
  const card = await ask.list();
  if (card?.kind !== "ask_user" || !card.answerableOnBoard) throw new Error("前提不成立：看板没把屏幕上这张单题卡列成能点的");
  return { ask, card };
}

const labelsOn = (card: PendingQuestion | null): readonly string[] => card?.askUser?.items[0]?.options.map((option) => option.label) ?? [];

function click(ask: ObservedAsk, card: PendingQuestion, label: string) {
  return ask.answer(card.id, { kind: "ask_user", answers: [{ question: card.askUser?.items[0]?.question ?? "", selectedLabels: [label] }] });
}

const CHANGED = [
  { name: "题目差一个字", screen: single.replace("合到哪个分支（main 还是 release）？\n  ❯", "合到哪个目录（main 还是 release）？\n  ❯") },
  { name: "点的那一项换了字", screen: single.replace("2. release-2026-12\n", "2. release-2027-01\n") },
  { name: "没点的那一项换了字", screen: single.replace("3. 先不合，开草稿 PR\n", "3. 先不合，直接关掉 PR\n") },
  { name: "多出一个选项", screen: single.replace("    4. Type something else", "    4. 直接回滚 revert\n       退回上一版\n    5. Type something else") },
  { name: "前两项调换了位置", screen: single.replace("1. main（主干）\n", "1. release-2026-12\n").replace("    2. release-2026-12\n", "    2. main（主干）\n") },
  { name: "单选变成多选", screen: single.replace("❯ 1. ", "❯ 1. [ ] ").replace("    2. release", "    2. [ ] release").replace("    3. 先不合", "    3. [ ] 先不合") },
  { name: "光标不见了", screen: single.replace("❯ 1.", "  1.") },
  { name: "变成批准框", screen: claudeScreen("approval") },
  { name: "变成 /model 菜单", screen: claudeScreen("model-menu") },
  { name: "终端变矮，只露出第 1 项", screen: claudeScreen("rows-9") },
];

it.each(CHANGED)("第 3 条：按之前再读一次屏幕，$name，一个键都不按", async ({ screen }) => {
  const { ask, card } = await showSingleCard();
  expect(screen, "画面确实改了").not.toBe(single);
  ask.terminal.show(screen);
  expect(await click(ask, card, "release-2026-12")).toMatchObject({ ok: false });
  expect(ask.terminal.keys()).toEqual([]);
});

it("第 3 条：按之前那次屏幕没读全，一个键都不按", async () => {
  const { ask, card } = await showSingleCard();
  ask.cutReadsShort();
  expect(await click(ask, card, "release-2026-12")).toMatchObject({ ok: false });
  expect(ask.terminal.keys()).toEqual([]);
});

it.each([
  { name: "点之前已经在终端里答完", screen: "single-answered" },
  { name: "对话切走，屏幕上是另一段对话和空的输入框", screen: "list-idle" },
])("第 4 条：$name，点旧卡不按键，旧卡也不再给点", async ({ screen }) => {
  const { ask, card } = await showSingleCard();
  ask.terminal.show(claudeScreen(screen));
  expect(await click(ask, card, "main（主干）")).toMatchObject({ ok: false });
  expect((await ask.list())?.answerableOnBoard ?? false).toBe(false);
  await click(ask, card, "main（主干）");
  expect(ask.terminal.keys()).toEqual([]);
});

const REPLACED = [
  { name: "题目相同、选项不同（两张都有「main（主干）」，位置不一样）", screen: "single-other-options", labels: OTHER_LABELS },
  { name: "题目选项都相同、但是新的一张", screen: "single", labels: TARGET.labels },
];

it.each(REPLACED)("第 4 条：换了一张，$name：看板还没刷新时点旧卡不按键", async ({ screen }) => {
  const { ask, card } = await showSingleCard();
  ask.terminal.show(claudeScreen(screen), claudeScreen("single-answered"));
  ask.waitAgainUnnoticed(LATER);
  expect(await click(ask, card, "main（主干）")).toMatchObject({ ok: false });
  expect(ask.terminal.keys()).toEqual([]);
});

it.each(REPLACED)("第 4 条：换了一张，$name：别的设备已经刷出新卡，这边还点旧卡也不按键；点新卡才按中", async ({ screen, labels }) => {
  const { ask, card } = await showSingleCard();
  ask.terminal.show(claudeScreen(screen), claudeScreen("single-answered"));
  ask.waitAgain(LATER);
  const fresh = await ask.list();
  if (fresh === null) throw new Error("看板没有列出新的这张卡");
  expect({ answerableOnBoard: fresh.answerableOnBoard, labels: labelsOn(fresh) }).toEqual({ answerableOnBoard: true, labels });
  expect(await click(ask, card, "main（主干）"), "旧卡").toMatchObject({ ok: false });
  expect(ask.terminal.keys(), "点旧卡一个键都不按").toEqual([]);
  expect(await click(ask, fresh, "main（主干）"), "新卡").toMatchObject({ ok: true });
  expect(ask.terminal.taken()).toEqual([{ stop: labels.indexOf("main（主干）"), ticked: [] }]);
});

it("第 4 条：在看板上答过的卡不再冒出来，再点一次也不按键；之后又问一模一样的一张，照样列出来、能点", async () => {
  const { ask, card } = await showSingleCard();
  expect(await click(ask, card, "release-2026-12")).toMatchObject({ ok: true });
  const keysOnce = ask.terminal.keys();
  expect((await ask.list())?.answerableOnBoard ?? false, "Claude 还没报「在忙」时，答过的卡也不再给点").toBe(false);
  expect(await click(ask, card, "release-2026-12")).toMatchObject({ ok: false });
  expect(ask.terminal.keys(), "第二次点没有多按键").toEqual(keysOnce);

  ask.terminal.show(single, claudeScreen("single-answered"));
  ask.waitAgain(LATER);
  const again = await ask.list();
  if (again === null) throw new Error("看板没有列出新问的这张卡");
  expect({ answerableOnBoard: again.answerableOnBoard, labels: labelsOn(again) }).toEqual({ answerableOnBoard: true, labels: TARGET.labels });
  expect(await click(ask, again, "先不合，开草稿 PR")).toMatchObject({ ok: true });
  expect(ask.terminal.taken()).toEqual([{ stop: 1, ticked: [] }, { stop: 2, ticked: [] }]);
});

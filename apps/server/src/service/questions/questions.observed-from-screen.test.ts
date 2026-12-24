import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { ClaudeAskTerminal } from "../../board-observed-claude-ask-1058-terminal-test-fixture.ts";
import { claudeScreen, type TakenRow } from "./questions.claude-terminal-test-fixture.ts";
import {
  askStatusText,
  observeHandStartedClaude,
  type AskTruth,
  type ObservedAsk,
  type ObservedAskSetup,
} from "./questions.observed-ask-test-fixture.ts";

// 手起的 Claude（没有相关钩子）弹答题卡，对话记录里没有这张卡，只有屏幕上有。标准见 #1406 负责人的评论，
// 这里管第 1、2、5 条；第 3、4 条（按之前核对、旧卡）在 questions.observed-stale-card.test.ts。
// 画面全是真 Claude Code 2.1.356 屏幕上录的（claude-screens/）；用代码改过的那几张，测试名里写明「改动」。

const TARGET: AskTruth = {
  question: "这次修复要合到哪个分支（main 还是 release）？",
  labels: ["main（主干）", "release-2026-12", "先不合，开草稿 PR"],
};
const WRAPPED: AskTruth = {
  question: "夜间构建 nightly 已经修好，接下来这批改动要先合到哪个分支，才不会影响今晚 22:00 的定时发布和 QA 的回归测试？",
  labels: [
    "合到 main（主干），今晚随 nightly build 一起发布，影响面最大但最快",
    "release-2026-12",
    "Keep it as a draft pull request until somebody has reviewed every file",
  ],
};
const CHANNELS: AskTruth = { question: "发布以后通知哪些地方？", labels: ["飞书群", "邮件日报", "GitHub Release"] };
const WHEN: AskTruth = { question: "什么时候发布？", labels: ["今晚 22:00", "明早 9 点"] };
const README: AskTruth = {
  question: "要不要顺手把 README 里过期的安装步骤一起改掉？",
  labels: ["一起改，放进同一个 PR，评审的人一次看完就行", "不改"],
};
const LIST_INSIDE: AskTruth = {
  question: "发布前还差一步？先看清单：\n1. 跑完回归\n2. 写发布说明\n\n选一个先做：",
  labels: ["2. 写发布说明", "跑完回归"],
};

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

function observe(setup: ObservedAskSetup): ObservedAsk {
  const ask = observeHandStartedClaude(setup);
  opened.push(ask);
  return ask;
}

const compact = (text: string): string => text.replace(/\s+/gu, "");

/** 卡上写的题目和选项，去掉空白再比：折行的地方原来有没有空格，屏幕上看不出来。 */
function shownOn(card: PendingQuestion | null): AskTruth | null {
  const item = card?.askUser?.items[0];
  return item === undefined ? null : { question: compact(item.question), labels: item.options.map((option) => compact(option.label)) };
}

function compactTruth(truth: AskTruth): AskTruth {
  return { question: compact(truth.question), labels: truth.labels.map(compact) };
}

async function listAnswerable(ask: ObservedAsk, truth: AskTruth): Promise<PendingQuestion> {
  const card = await ask.list();
  if (card === null) throw new Error("看板没有列出这个 AI 的问题");
  expect({ kind: card.kind, answerableOnBoard: card.answerableOnBoard }, "这张卡在看板上能点").toEqual({ kind: "ask_user", answerableOnBoard: true });
  expect(card.askUser?.items, "一次只显示屏幕上这一道题").toHaveLength(1);
  expect(shownOn(card), "题目和选项跟屏幕上一致，Claude 自己加的行不算选项").toEqual(compactTruth(truth));
  return card;
}

/** 照卡上写的原文，点第 `picks` 个选项并提交。 */
function clickOptions(ask: ObservedAsk, card: PendingQuestion, picks: readonly number[]) {
  if (card.kind === "approval") return ask.answer(card.id, { kind: "approval", decision: "allow" });
  const item = card.askUser?.items[0];
  const selectedLabels = picks.flatMap((pick) => item?.options[pick]?.label ?? []);
  return ask.answer(card.id, { kind: "ask_user", answers: [{ question: item?.question ?? "", selectedLabels }] });
}

/** 不管看板给不给点，都硬交一次答案（旧页面、别的设备都可能这么交）。 */
async function forceAnswer(ask: ObservedAsk, card: PendingQuestion, truth: AskTruth): Promise<void> {
  const shown = card.askUser?.items[0];
  await ask.answer(card.id, card.kind === "approval" ? { kind: "approval", decision: "allow" } : {
    kind: "ask_user",
    answers: [{ question: shown?.question ?? truth.question, selectedLabels: [shown?.options[0]?.label ?? truth.labels[0] ?? ""] }],
  });
}

interface Offer {
  readonly offered: boolean;
  /** 能点时卡上写的题目和选项（去掉空白）；不能点时是 null。 */
  readonly shown: AskTruth | null;
  /** 这一次点下去，终端里选中的行。 */
  readonly taken: readonly TakenRow[];
  /** 不给点却还是按下去的键。 */
  readonly keysWhenRefused: readonly string[];
}

/** 看板给点就照着点；不给点就硬交一次，看有没有按键。 */
async function clickIfOffered(ask: ObservedAsk, truth: AskTruth, picks: readonly number[]): Promise<Offer> {
  const takenBefore = ask.terminal.taken().length;
  const keysBefore = ask.terminal.keys().length;
  const card = await ask.list();
  if (card?.answerableOnBoard === true) {
    await clickOptions(ask, card, picks);
    return { offered: true, shown: shownOn(card), taken: ask.terminal.taken().slice(takenBefore), keysWhenRefused: [] };
  }
  if (card !== null) await forceAnswer(ask, card, truth);
  return { offered: false, shown: null, taken: ask.terminal.taken().slice(takenBefore), keysWhenRefused: ask.terminal.keys().slice(keysBefore) };
}

/** 两种做法都算对：给点就必须是 `truth` 这一题、选中 `taken`；不给点就一个键都不按。 */
function rightOffer(offered: boolean, truth: AskTruth, taken: TakenRow): Offer {
  return offered
    ? { offered, shown: compactTruth(truth), taken: [taken], keysWhenRefused: [] }
    : { offered, shown: null, taken: [], keysWhenRefused: [] };
}

interface ClickCase {
  readonly name: string;
  readonly screen: string;
  readonly truth: AskTruth;
  readonly pick: number;
}

const CLICKABLE: readonly ClickCase[] = [
  { name: "120 列，卡上面的正文里还有一个编号列表", screen: "single", truth: TARGET, pick: 1 },
  { name: "46 列，题目折成两行", screen: "single-narrow", truth: TARGET, pick: 2 },
  { name: "46 列，题目折成三行、选项和说明也折行，中英文混排", screen: "wrapped-narrow", truth: WRAPPED, pick: 2 },
];

it.each(CLICKABLE)("第 1 条：记录里没有卡、屏幕上是完整的单题卡（$name），看板显示的跟屏幕一致，点一下 AI 收到的就是那一项", async ({ screen, truth, pick }) => {
  const ask = observe({ screens: [claudeScreen(screen), claudeScreen("single-answered")], statusText: askStatusText(truth) });
  const card = await listAnswerable(ask, truth);
  expect(card.askUser?.items[0]?.multiSelect, "单选").toBe(false);
  expect(await clickOptions(ask, card, [pick])).toMatchObject({ ok: true });
  expect(ask.terminal.taken(), "终端里选中的正是点的那一项").toEqual([{ stop: pick, ticked: [] }]);
  expect(ask.terminal.stray(), "没有多按一个键").toEqual([]);
});

it("第 1 条：光标不在第一项时（有人在终端里按过方向键），点第一项选中的还是第一项", async () => {
  const ask = observe({ screens: [claudeScreen("single"), claudeScreen("single-answered")], statusText: askStatusText(TARGET) });
  for (let times = 0; times < 3; times += 1) ask.terminal.press("down");
  const card = await listAnswerable(ask, TARGET);
  expect(await clickOptions(ask, card, [0])).toMatchObject({ ok: true });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
});

it("第 1 条：多选的单题卡，点两项再提交，终端里勾上的正是这两项", async () => {
  const ask = observe({ screens: [claudeScreen("multi"), claudeScreen("single-answered")], statusText: askStatusText(CHANNELS) });
  const card = await listAnswerable(ask, CHANNELS);
  expect(card.askUser?.items[0]?.multiSelect, "多选").toBe(true);
  expect(await clickOptions(ask, card, [0, 2])).toMatchObject({ ok: true });
  expect(ask.terminal.taken(), "停在 Submit 那一行按的回车，勾的是第 1、3 项").toEqual([{ stop: 4, ticked: [0, 2] }]);
  expect(ask.terminal.stray()).toEqual([]);
});

it("第 1 条：旧版 Claude 的画面多两行「Type something.」「Chat about this」，都不算选项，点了也不会按到", async () => {
  const older = new ClaudeAskTerminal({
    transcript: ["❯ 修一下 nightly", "", "⏺ 已修好，合之前确认一下目标分支。"], header: "目标分支", question: TARGET.question, multiSelect: false,
    options: TARGET.labels.map((label) => ({ label, description: "按这个来，today" })), cursor: 4,
  });
  const ask = observe({ screens: [older.render(), claudeScreen("single-answered")], statusText: askStatusText(TARGET) });
  const card = await listAnswerable(ask, TARGET);
  expect(await clickOptions(ask, card, [2])).toMatchObject({ ok: true });
  expect(ask.terminal.taken()).toEqual([{ stop: 2, ticked: [] }]);
});

/** 记录里的同一道题，每个选项下面的说明由 `describeAs` 定；`TARGET` 屏幕上的说明见 claude-screens/single.txt。 */
const recordedTarget = (describeAs: (label: string, at: number) => string) => ({
  question: TARGET.question, header: "目标分支", multiSelect: false, options: TARGET.labels.map((label, at) => ({ label, description: describeAs(label, at) })),
});
const SHOWN_DESCRIPTIONS = claudeScreen("single").split("\n").flatMap((line) => /^ {7}(\S.*)$/u.exec(line)?.[1] ?? []);

it("第 1 条：记录里有卡时照旧按记录来，题目、选项和说明都用记录里的原文；屏幕上的说明跟它不一样，点了一个键都不按", async () => {
  const recorded = recordedTarget((label) => `记录里的说明：${label}`);
  const ask = observe({ screens: [claudeScreen("single"), claudeScreen("single-answered")], statusText: askStatusText(TARGET), recordedInput: { questions: [recorded] } });
  const card = await listAnswerable(ask, TARGET);
  expect(card.askUser?.items[0]).toMatchObject({ question: recorded.question, header: recorded.header, options: recorded.options });
  expect(await clickOptions(ask, card, [1])).toMatchObject({ ok: false });
  expect(ask.terminal.keys()).toEqual([]);
  expect(ask.terminal.taken()).toEqual([]);
});

it("第 1 条：记录里有卡、说明跟屏幕上一样，点了按中点的那一项", async () => {
  const recorded = recordedTarget((...[, at]) => SHOWN_DESCRIPTIONS[at] ?? "");
  const ask = observe({ screens: [claudeScreen("single"), claudeScreen("single-answered")], statusText: askStatusText(TARGET), recordedInput: { questions: [recorded] } });
  const card = await listAnswerable(ask, TARGET);
  expect(await clickOptions(ask, card, [1])).toMatchObject({ ok: true });
  expect(ask.terminal.taken()).toEqual([{ stop: 1, ticked: [] }]);
});

const MARKED: AskTruth = { question: "哪一项排第一？", labels: ["入口文件", "旧日志", "并进去", "构建结果"] };
/** Claude 2.1.357 写进记录的原文；同一张卡的画面在 claude-screens/single-marked-descriptions.txt。 */
const MARKED_DESCRIPTIONS = ["重写 `__init__.py` 这一份", "删 `*.log,*.tmp` 两类", "**立刻**并，*夜里*再发版", "删 build/* 这些"];

it.each([
  { from: "记录", recorded: true },
  { from: "屏幕", recorded: false },
])("说明里带反引号和星号，真画面照原文画、记号都在：卡从$from认出来，说明一字不差，点哪项按中哪项", async ({ recorded }) => {
  const options = MARKED.labels.map((label, at) => ({ label, description: MARKED_DESCRIPTIONS[at] ?? "" }));
  const recordedInput = { questions: [{ question: MARKED.question, header: "排顺序", multiSelect: false, options }] };
  for (const pick of options.keys()) {
    const ask = observe({
      screens: [claudeScreen("single-marked-descriptions"), claudeScreen("single-answered")], statusText: askStatusText(MARKED), ...(recorded ? { recordedInput } : {}),
    });
    const card = await listAnswerable(ask, MARKED);
    expect(card.askUser?.items[0]?.options.map((option) => option.description)).toEqual(MARKED_DESCRIPTIONS);
    expect(await clickOptions(ask, card, [pick])).toMatchObject({ ok: true });
    expect(ask.terminal.taken()).toEqual([{ stop: pick, ticked: [] }]);
  }
});

const MAYBE_CLICKABLE: readonly ClickCase[] = [
  { name: "46 列，选项折行的地方看不出是选项还是说明", screen: "wrapped-label-narrow", truth: README, pick: 1 },
  { name: "14 行高，最下面写着「+1 more option」", screen: "rows-14", truth: TARGET, pick: 2 },
  { name: "题目里自带编号列表，选项文字也以「2.」开头", screen: "list-in-question", truth: LIST_INSIDE, pick: 1 },
  { name: "终端里已经打了半句自己的话，第 4 行变成「hi」", screen: "typed-draft", truth: TARGET, pick: 1 },
];

it.each(MAYBE_CLICKABLE)("第 1、2 条：$name。拼得准才给点，给点就一字不差、按中点的那一项；拼不准就不给点、不按键", async ({ screen, truth, pick }) => {
  const ask = observe({ screens: [claudeScreen(screen), claudeScreen("single-answered")], statusText: askStatusText(truth) });
  const got = await clickIfOffered(ask, truth, [pick]);
  expect(got).toEqual(rightOffer(got.offered, truth, { stop: pick, ticked: [] }));
});

const single = claudeScreen("single");
const withoutHeading = single.split("\n").filter((line, at, all) => !(line.startsWith("───") || line.startsWith("  Ask · ") || (line === "" && at > all.findIndex((l) => l.startsWith("● "))))).join("\n");

interface RefusedCase {
  readonly name: string;
  readonly screen: string;
  readonly waitingKind?: "answer" | "approval";
  readonly statusText?: string;
}

const REFUSED: readonly RefusedCase[] = [
  { name: "9 行高，只露出第 1 项，写着「+3 more options」", screen: claudeScreen("rows-9") },
  { name: "9 行高，光标移到第 3 项，前两项卷上去了", screen: claudeScreen("rows-9-moved") },
  { name: "46 列 12 行，题目上面和后面的选项都没露全", screen: claudeScreen("wrapped-rows-12"), statusText: askStatusText(WRAPPED) },
  { name: "改动：去掉横线和标题行，题目紧挨着上面的正文", screen: withoutHeading },
  { name: "改动：去掉光标", screen: single.replace("❯ 1.", "  1.") },
  { name: "改动：一屏两个光标", screen: single.replace("    3. 先不合", "  ❯ 3. 先不合") },
  { name: "三种工具以外的批准框", screen: claudeScreen("approval"), waitingKind: "approval", statusText: "approve WebFetch: https://example.com" },
  { name: "信任目录的框", screen: claudeScreen("trust-folder"), waitingKind: "approval", statusText: "trust this folder" },
  { name: "/model 菜单", screen: claudeScreen("model-menu") },
  { name: "正文里的编号列表，下面是空的输入框", screen: claudeScreen("list-idle") },
  { name: "历史里已经答完的卡", screen: claudeScreen("single-answered") },
];

it.each(REFUSED)("第 2 条：认不准就不给点（$name）：照旧显示画面，硬交答案也一个键都不按", async ({ screen, waitingKind, statusText }) => {
  const ask = observe({ screens: [screen], statusText: statusText ?? askStatusText(TARGET), ...(waitingKind === undefined ? {} : { waitingKind }) });
  const card = await ask.list();
  if (card === null) throw new Error("看板没有列出这个 AI 的问题");
  expect(card.answerableOnBoard, "请回终端答").toBe(false);
  expect(card.observedFallbackScreen, "画面照旧显示").toContain(screen.trim().split("\n").at(-1)?.trim());
  await forceAnswer(ask, card, TARGET);
  expect(ask.terminal.keys()).toEqual([]);
});

it("第 2 条：屏幕没读全（hc 说这次读的不完整）就不给点，一个键都不按", async () => {
  const ask = observe({ screens: [single], statusText: askStatusText(TARGET) });
  ask.cutReadsShort();
  const card = await ask.list();
  if (card === null) throw new Error("看板没有列出这个 AI 的问题");
  expect(card.answerableOnBoard).toBe(false);
  await forceAnswer(ask, card, TARGET);
  expect(ask.terminal.keys()).toEqual([]);
});

const STEPS = [
  { screen: "steps-target", truth: TARGET, picks: [1], taken: { stop: 1, ticked: [] } },
  { screen: "steps-channels", truth: CHANNELS, picks: [0, 2], taken: { stop: 4, ticked: [0, 2] } },
  { screen: "steps-time", truth: WHEN, picks: [1], taken: { stop: 1, ticked: [] } },
] as const;

it.each(STEPS)("第 5 条：三道题的卡停在「$truth.question」这一页（状态文字还写着第一题）：能点的话必须就是这一题，不能点就不按键", async ({ screen, truth, picks, taken }) => {
  const ask = observe({ screens: [claudeScreen(screen), claudeScreen("steps-submit")], statusText: askStatusText(TARGET) });
  const got = await clickIfOffered(ask, truth, picks);
  expect(got).toEqual(rightOffer(got.offered, truth, taken));
});

it("第 5 条：三道题从头点到提交页，每一步只作用于屏幕上那一题，提交页能点的话只会是 Submit answers 或 Cancel", async () => {
  const ask = observe({ screens: [...STEPS.map((step) => claudeScreen(step.screen)), claudeScreen("steps-submit"), claudeScreen("steps-answered")], statusText: askStatusText(TARGET) });
  for (const { truth, picks, taken } of STEPS) {
    const got = await clickIfOffered(ask, truth, picks);
    expect(got).toEqual(rightOffer(got.offered, truth, taken));
    if (!got.offered) return;
  }
  const submit = await clickIfOffered(ask, { question: "", labels: ["Submit answers"] }, [0]);
  expect(submit.shown?.labels ?? ["Submitanswers", "Cancel"]).toEqual(["Submitanswers", "Cancel"]);
  expect({ taken: submit.taken, keysWhenRefused: submit.keysWhenRefused }).toEqual({ taken: submit.offered ? [{ stop: 0, ticked: [] }] : [], keysWhenRefused: [] });
});

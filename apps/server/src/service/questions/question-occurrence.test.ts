import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema,
  type AskUserQuestionItem, type ConversationBlock, type PendingQuestion,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { isSameAskItem, showsSameDescriptions } from "./ask-card-answer.ts";
import {
  isSameOccurrence, makeRecordCardId, makeRepeatedCardId, readRecordedCalls, screenOrigin, type HeldCard,
} from "./question-occurrence.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

// 两次看到的是不是同一次提问（#1509）：拿不准就算不是。

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-1");
const STOPPED = "2026-12-23T09:16:12.000Z";
const LATER = "2026-12-23T09:17:44.000Z";
const CLEAN: AskUserQuestionItem = {
  question: "可以继续吗？", multiSelect: false, allowFreeText: false,
  options: [{ label: "先停下", description: "什么都不做" }, { label: "继续", description: "只清本机的构建缓存" }],
};
const PUBLISH: AskUserQuestionItem = { ...CLEAN, options: [{ label: "先停下", description: "什么都不做" }, { label: "继续", description: "直接推到生产环境" }] };

function cardOf(item: AskUserQuestionItem | null, askedAt = STOPPED): PendingQuestion {
  const base = {
    id: makeRecordCardId(AGENT_ID, "card"), questionNumber: 1, source: "observed" as const, agentId: AGENT_ID, agentName: "hand-started",
    provider: "claude_code" as const, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
    projectName: "demo", isWorkerRole: false, askedAt,
  };
  if (item !== null) return { ...base, kind: "ask_user", answerableOnBoard: true, askUser: { items: [item] } };
  return { ...base, kind: "approval", answerableOnBoard: false, approval: { toolName: "question", summary: null, command: null, inputPreview: null, suggestions: [] } };
}

type ToolCallBlock = Extract<ConversationBlock, { readonly kind: "tool_call" }>;

function ask(call: string, status: "running" | "succeeded", item = CLEAN, input: string | null = null): ToolCallBlock {
  return {
    id: `block-${call}`, sessionId: SESSION_ID, kind: "tool_call", timestamp: STOPPED, toolCallId: call, toolName: "AskUserQuestion", status,
    summary: null, inputPreview: input ?? JSON.stringify({ questions: [item] }), inputTruncated: false, inputOutputId: null,
    fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
}

const record = (...blocks: readonly ConversationBlock[]) => readRecordedCalls(SESSION_ID, blocks);
const callOf = (block: ConversationBlock): string => record(block).waitingCall ?? "";
const fromRecord: HeldCard = { question: cardOf(CLEAN), origin: { kind: "record", call: callOf(ask("a", "running")) } };
const OLD = ask("old", "succeeded");
const fromScreen: HeldCard = { question: cardOf(CLEAN), origin: screenOrigin(record(OLD)) };

describe("从记录认出来的卡", () => {
  it.each([
    { name: "还在等同一次调用，停下的时间变了也算", now: { question: cardOf(CLEAN, LATER), record: record(ask("a", "running")) }, same: true },
    { name: "字一样、编号不同", now: { question: cardOf(CLEAN), record: record(ask("a", "succeeded"), ask("b", "running")) }, same: false },
    { name: "那一次已经答完，没有别的在等", now: { question: cardOf(CLEAN), record: record(ask("a", "succeeded")) }, same: false },
    { name: "记录读不出，停下的时间没变", now: { question: cardOf(null), record: null }, same: true },
    { name: "记录读不出，停下的时间变了", now: { question: cardOf(null, LATER), record: null }, same: false },
    { name: "记录读不出，屏幕上选项说明变了", now: { question: cardOf(PUBLISH), record: null }, same: false },
  ])("$name：$same", ({ now, same }) => {
    expect(isSameOccurrence(fromRecord, now)).toBe(same);
  });

  it("同一个编号换了会话，不是同一次", () => {
    const other = readRecordedCalls("sess-2", [ask("a", "running")]);
    expect(isSameOccurrence(fromRecord, { question: cardOf(CLEAN), record: other })).toBe(false);
  });
});

describe("从屏幕认出来的卡", () => {
  it.each([
    { name: "记录后来才写进同一次", now: { question: cardOf(CLEAN), record: record(OLD, ask("a", "running")) }, same: true },
    { name: "认卡以前答过一次一样的，不算数", now: { question: cardOf(CLEAN), record: record(OLD) }, same: true },
    { name: "认卡以后那一次答完，又问了一遍", now: { question: cardOf(CLEAN), record: record(OLD, ask("a", "succeeded"), ask("b", "running")) }, same: false },
    { name: "认卡以后那一次答完，新的还没写进记录", now: { question: cardOf(CLEAN), record: record(OLD, ask("a", "succeeded")) }, same: false },
    { name: "认卡以后答完的那次看不清问了什么", now: { question: cardOf(CLEAN), record: record(OLD, ask("a", "succeeded", CLEAN, "{\"questions\": [")) }, same: false },
    { name: "认卡以后答完的是另一道", now: { question: cardOf(CLEAN), record: record(OLD, ask("a", "succeeded", PUBLISH)) }, same: true },
    { name: "停下的时间变了", now: { question: cardOf(CLEAN, LATER), record: record(OLD) }, same: false },
    { name: "在等的换成另一道", now: { question: cardOf(PUBLISH), record: record(OLD, ask("a", "running", PUBLISH)) }, same: false },
    { name: "认卡那一刻的位置找不到了", now: { question: cardOf(CLEAN), record: record(ask("z", "running")) }, same: false },
  ])("$name：$same", ({ now, same }) => {
    expect(isSameOccurrence(fromScreen, now)).toBe(same);
  });

  it("一次调用问了几道：有一道就是卡上这道，算同一次；答完以后就不算", () => {
    const both = JSON.stringify({ questions: [PUBLISH, CLEAN] });
    const waiting = { ...cardOf(PUBLISH), answerableOnBoard: false, askUser: { items: [PUBLISH, CLEAN] } };
    expect(isSameOccurrence(fromScreen, { question: waiting, record: record(OLD, ask("a", "running", CLEAN, both)) })).toBe(true);
    expect(isSameOccurrence(fromScreen, { question: cardOf(CLEAN), record: record(OLD, ask("a", "succeeded", CLEAN, both)) })).toBe(false);
  });

  describe("认卡时记录里已经有在等的提问", () => {
    const both = JSON.stringify({ questions: [CLEAN, PUBLISH] });
    const waiting = ask("a", "running", CLEAN, both);
    const command: ToolCallBlock = { ...ask("cmd", "running"), toolName: "Bash" };
    const held: HeldCard = { question: cardOf(CLEAN), origin: screenOrigin(record(waiting)) };
    const seenWithCommand: HeldCard = { question: cardOf(CLEAN), origin: screenOrigin(record(waiting, command)) };
    it.each([
      { name: "还是同一个编号", card: held, now: { question: cardOf(CLEAN), record: record(waiting) }, same: true },
      { name: "字一样、编号不同", card: held, now: { question: cardOf(CLEAN), record: record(ask("a", "succeeded"), ask("b", "running")) }, same: false },
      { name: "那一次已经答完", card: held, now: { question: cardOf(CLEAN), record: record(ask("a", "succeeded")) }, same: false },
      { name: "编号相同，但一次问了几道、已经翻到下一道", card: held, now: { question: cardOf(PUBLISH), record: record(waiting) }, same: false },
      { name: "旁边的命令跑完了，提问还在等", card: seenWithCommand, now: { question: cardOf(CLEAN), record: record(waiting, { ...command, status: "succeeded" }) }, same: true },
      { name: "旁边又跑起一条命令，提问还在等", card: held, now: { question: cardOf(CLEAN), record: record(waiting, command) }, same: true },
      { name: "记录读不出，停下的时间没变", card: held, now: { question: cardOf(CLEAN), record: null }, same: true },
    ])("$name：$same", ({ card, now, same }) => {
      expect(isSameOccurrence(card, now)).toBe(same);
    });
  });

  it("认卡时记录读不出：记录里有一次一样的已经答完，分不清先后，算不是", () => {
    const blind: HeldCard = { question: cardOf(CLEAN), origin: screenOrigin(null) };
    expect(isSameOccurrence(blind, { question: cardOf(CLEAN), record: record(OLD) })).toBe(false);
    expect(isSameOccurrence(blind, { question: cardOf(CLEAN), record: record(ask("a", "running")) })).toBe(true);
  });
});

it("题号：换一次就换，同一次不变，看不到题目", () => {
  const first = makeRecordCardId(AGENT_ID, callOf(ask("a", "running")));
  expect(first).toMatch(/^q:obs_m1_t1_[0-9a-f]{16}$/u);
  expect(makeRecordCardId(AGENT_ID, callOf(ask("a", "running", PUBLISH)))).toBe(first);
  expect(makeRecordCardId(AGENT_ID, callOf(ask("b", "running")))).not.toBe(first);
  expect(makeRepeatedCardId(AGENT_ID, first, record(OLD))).not.toBe(first);
});

describe("选项下面的说明", () => {
  const item: AskUserQuestionItem = {
    question: "这次修复要合到哪个分支（main 还是 release）？", multiSelect: false, allowFreeText: false,
    options: [
      { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
      { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
      { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
    ],
  };
  const single = claudeScreen("single");
  const line = "发到 12 月发布分支，先给 QA 验证\n";
  it.each([
    { name: "原样", screen: single, same: true },
    { name: "窄屏折了行", screen: claudeScreen("single-narrow"), same: true },
    { name: "折在说明中间", screen: single.replace(line, "发到 12 月发布分支，先给\n       QA 验证\n"), same: true },
    { name: "被截短，末尾是省略号", screen: single.replace(line, "发到 12 月发布…\n"), same: true },
    { name: "少了半句，没有省略号", screen: single.replace(line, "发到 12 月发布分支\n"), same: false },
    { name: "换了说法", screen: single.replace(line, "直接推到生产环境\n"), same: false },
    { name: "说明没了", screen: single.replace(`       ${line}`, ""), same: false },
  ])("$name：$same", ({ screen, same }) => {
    expect(showsSameDescriptions(screen, item, undefined)).toBe(same);
  });

  const marked = (description: string): AskUserQuestionItem => ({
    ...item, options: item.options.map((option, at) => (at === 1 ? { ...option, description } : option)),
  });
  it.each([
    { one: "清掉 *.log,*.tmp", other: "清掉 .log,.tmp" },
    { one: "覆盖 __init__.py", other: "覆盖 init.py" },
    { one: "先跑 `pnpm test`", other: "先跑 pnpm test" },
  ])("说明里的 Markdown 记号是原文：「$one」跟「$other」不是同一道", ({ one, other }) => {
    for (const [recorded, shown] of [[one, other], [other, one]] as const) {
      expect(isSameAskItem(marked(recorded), marked(shown))).toBe(false);
      expect(showsSameDescriptions(single.replace(line, `${shown}\n`), marked(recorded), undefined)).toBe(false);
    }
    expect(isSameAskItem(marked(one), marked(one))).toBe(true);
    expect(showsSameDescriptions(single.replace(line, `${one}\n`), marked(one), undefined)).toBe(true);
  });

  it("主目录路径在卡上写成 ~，屏幕上是原文，折了行也认得出", () => {
    const shown = { ...item, options: item.options.map((option, at) => (at === 1 ? { ...option, description: "写进 ~/demo" } : option)) };
    expect(showsSameDescriptions(single.replace(line, "写进 /home/someone/demo\n"), shown, undefined)).toBe(true);
    expect(showsSameDescriptions(single.replace(line, "写进 /home/some\n       one/demo\n"), shown, undefined)).toBe(true);
    expect(showsSameDescriptions(single.replace(line, "写进 /srv/me/demo\n"), shown, "/srv/me")).toBe(true);
  });
});

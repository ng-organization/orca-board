import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  TerminalIdSchema,
  type AgentSummary,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { createQuestionService } from "./question-service.ts";
import { claudeScreen } from "./questions/questions.claude-terminal-test-fixture.ts";
import {
  askStatusText,
  observeHandStartedClaude,
  type ObservedAsk,
  type ObservedAskSetup,
} from "./questions/questions.observed-ask-test-fixture.ts";

const FAKE_HOME_DIR = "/srv/fake-home";
const ANSWERED_SCREEN = "● Answered Claude's questions:\n  ⎿  · 已完成选择\n\n✻ Working… (esc to interrupt)";

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

function observe(setup: ObservedAskSetup): ObservedAsk {
  const ask = observeHandStartedClaude({ homeDir: FAKE_HOME_DIR, ...setup });
  opened.push(ask);
  return ask;
}

interface ScreenOptionSpec {
  readonly labelLines: readonly string[];
  readonly descriptionLines?: readonly string[];
}

interface SyntheticAskScreenSpec {
  readonly columns: number;
  readonly headerLine: string;
  readonly questionRows: readonly string[];
  readonly multiSelect?: boolean;
  readonly options: readonly ScreenOptionSpec[];
}

function buildSyntheticAskScreen(spec: SyntheticAskScreenSpec): string {
  const rule = "─".repeat(spec.columns);
  const multi = spec.multiSelect === true;
  const descIndent = multi ? "           " : "       ";
  const optionRows = spec.options.flatMap((opt, idx) => {
    const cursor = idx === 0 ? "❯" : " ";
    const box = multi ? "[ ] " : "";
    const first = `  ${cursor} ${String(idx + 1)}. ${box}${opt.labelLines[0] ?? ""}`;
    const wrappedLabel = opt.labelLines.slice(1).map((line) => `${descIndent}${line}`);
    const desc = (opt.descriptionLines ?? []).map((line) => `${descIndent}${line}`);
    return [first, ...wrappedLabel, ...desc];
  });
  const freeIndex = spec.options.length + 1;
  const freeRow = multi
    ? `    ${String(freeIndex)}. [ ] Type something else`
    : `    ${String(freeIndex)}. Type something else`;
  const submitRows = multi ? [spec.headerLine.startsWith("  Ask  ") ? "       Next" : "       Submit"] : [];
  const footer = multi
    ? "  ↑/↓ to navigate · space to toggle · esc to cancel"
    : "  ↑/↓ to navigate · enter to select · esc to cancel";
  return [
    "❯ 运行演练前确认参数",
    "",
    rule,
    spec.headerLine,
    "",
    ...spec.questionRows,
    ...optionRows,
    freeRow,
    ...submitRows,
    "",
    footer,
  ].join("\n");
}

const compact = (text: string): string => text.replace(/\s+/gu, "");

async function requireAnswerableCard(ask: ObservedAsk): Promise<PendingQuestion> {
  const card = await ask.list();
  if (card === null || !card.answerableOnBoard || card.askUser === undefined) {
    throw new Error(`预期列出可答选择题卡，实际得到：${JSON.stringify(card)}`);
  }
  return card;
}

async function* emptyBoardEvents(): AsyncGenerator<Segment5BoardEvent, void, void> {
  await Promise.resolve();
  yield* [];
}

function makeInMemoryHookBoard(): BoardService {
  const projectId = ProjectIdSchema.parse("repo:1111111111111111");
  const agentId = AgentIdSchema.parse("m1:t1");
  const terminalId = TerminalIdSchema.parse("m1:t1");
  const summary: AgentSummary = {
    id: agentId,
    terminalId,
    machineCode: LOCAL_MACHINE_CODE,
    machineLabel: null,
    projectId,
    name: "fake-hook-agent",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "waiting",
    waitingKind: "answer",
    statusSince: "2026-12-25T06:00:00.000Z",
    activity: "Ask rehearsal",
    turnSeq: 1,
  };
  const project = { kind: "remote_repo" as const, id: projectId, machineCode: null, name: "fake-repo" };
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: "2026-12-25T06:00:05.000Z", latestSeq: 1, projects: [{ ...project, agents: [summary] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: emptyBoardEvents,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => ({
      summary,
      project,
      hcAddress: "t1",
      machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: null, machineConnected: true },
      terminal: null,
    }),
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: (id) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: id }),
    watchTerminalScreen: (id) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: id }),
  };
}

describe("终端画面认题与拼行：真换行保留、连续空行最多一行、软折行照旧接成一段", () => {
  const TRUE_NEWLINE_CASES: readonly {
    readonly name: string;
    readonly headerLine: string;
    readonly multiSelect: boolean;
    readonly statusQuestion: string;
    readonly statusLabels: readonly string[];
    readonly questionRows: readonly string[];
    readonly options: readonly ScreenOptionSpec[];
    readonly expectedQuestion: string;
    readonly expectedDescriptions: readonly string[];
  }[] = [
    {
      name: "120 列宽屏单题单选：短行真换行与连续空行压成单空行，说明两行短句保留换行",
      headerLine: "  Ask · 演练通道",
      multiSelect: false,
      statusQuestion:
        "请先核对演练清单（https://example.invalid/checklist）：\n1. 静态检查通过\n2. 冒烟用例通过\n\n\n现在切哪条通道？",
      statusLabels: ["灰度通道", "全量通道"],
      questionRows: [
        "  │ 请先核对演练清单（https://example.invalid/checklist）：",
        "  │ 1. 静态检查通过",
        "  │ 2. 冒烟用例通过",
        "  │",
        "  │",
        "  │ 现在切哪条通道？",
      ],
      options: [
        {
          labelLines: ["灰度通道"],
          descriptionLines: ["先看 https://example.invalid/canary", "仅放十分之一流量"],
        },
        {
          labelLines: ["全量通道"],
          descriptionLines: ["先看 https://example.invalid/full", "全部实例一次切完"],
        },
      ],
      expectedQuestion:
        "请先核对演练清单（https://example.invalid/checklist）：\n1. 静态检查通过\n2. 冒烟用例通过\n\n现在切哪条通道？",
      expectedDescriptions: [
        "先看 https://example.invalid/canary\n仅放十分之一流量",
        "先看 https://example.invalid/full\n全部实例一次切完",
      ],
    },
    {
      name: "120 列宽屏单题多选：题目含一处空行与真换行，多选说明保留换行",
      headerLine: "  Ask · 通知范围",
      multiSelect: true,
      statusQuestion: "演练结束后发到哪里？\n\n参考 https://example.invalid/notify：",
      statusLabels: ["值班群", "归档周报"],
      questionRows: [
        "  │ 演练结束后发到哪里？",
        "  │",
        "  │ 参考 https://example.invalid/notify：",
      ],
      options: [
        {
          labelLines: ["值班群"],
          descriptionLines: ["即时推送", "附带 https://example.invalid/im-hook"],
        },
        {
          labelLines: ["归档周报"],
          descriptionLines: ["次日汇总", "附带 https://example.invalid/digest"],
        },
      ],
      expectedQuestion: "演练结束后发到哪里？\n\n参考 https://example.invalid/notify：",
      expectedDescriptions: [
        "即时推送\n附带 https://example.invalid/im-hook",
        "次日汇总\n附带 https://example.invalid/digest",
      ],
    },
    {
      name: "120 列宽屏分步卡第二题（状态栏仍停在第一题）：短行真换行与连续空行最多留一行",
      headerLine: "  Ask  演练通道 ✔   复核窗口   Submit",
      multiSelect: false,
      statusQuestion: "第一题状态残留？",
      statusLabels: ["灰度通道", "全量通道"],
      questionRows: [
        "  │ 第二步复核说明（https://example.invalid/window）：",
        "  │",
        "  │",
        "  │ 选哪个观察时长？",
      ],
      options: [
        {
          labelLines: ["十五分钟"],
          descriptionLines: ["快速回归", "无告警即放行"],
        },
        {
          labelLines: ["六十分钟"],
          descriptionLines: ["完整周期", "覆盖定时任务"],
        },
      ],
      expectedQuestion: "第二步复核说明（https://example.invalid/window）：\n\n选哪个观察时长？",
      expectedDescriptions: ["快速回归\n无告警即放行", "完整周期\n覆盖定时任务"],
    },
  ];

  it.each(TRUE_NEWLINE_CASES)(
    "永远成立（$name）：宽屏上分得清不是折行的真换行与单空行照留，连续空行最多留一行，交回后按键准确命中",
    async ({
      headerLine,
      multiSelect,
      statusQuestion,
      statusLabels,
      questionRows,
      options,
      expectedQuestion,
      expectedDescriptions,
    }) => {
      const screen = buildSyntheticAskScreen({
        columns: 120,
        headerLine,
        questionRows,
        multiSelect,
        options,
      });
      const ask = observe({
        screens: [screen, ANSWERED_SCREEN],
        statusText: askStatusText({ question: statusQuestion, labels: statusLabels }),
      });

      const card = await requireAnswerableCard(ask);
      const item = card.askUser?.items[0];
      expect(item?.question).toBe(expectedQuestion);
      expect(item?.options.map((opt) => opt.description)).toEqual(expectedDescriptions);

      const secondLabel = item?.options[1]?.label ?? "";
      const reply = await ask.answer(card.id, {
        kind: "ask_user",
        answers: [{ question: item?.question ?? "", selectedLabels: [secondLabel] }],
      });
      expect(reply).toMatchObject({ ok: true });
      expect(ask.terminal.taken()).toEqual([multiSelect ? { stop: 3, ticked: [1] } : { stop: 1, ticked: [] }]);
      expect(ask.terminal.stray()).toEqual([]);
    },
  );

  it.each([
    {
      name: "46 列窄屏单题卡：长题目和长说明贴近右边距折行，分不清真换行还是折行时接成一段不猜换行",
      headerLine: "  Ask · 备份策略",
      statusQuestion: "夜间归档已经在预发跑通，接下来要把哪一份配置同步到线上演练环境才稳妥？",
      statusLabels: ["方案甲", "方案乙"],
      questionRows: [
        "  │ 夜间归档已经在预发跑通，接下来要把哪一",
        "  │ 份配置同步到线上演练环境才稳妥？",
      ],
      descriptionRows: [
        "先在演练环境核对全部指标并保留回滚快",
        "照直到早班值守确认完毕",
      ],
      expectedQuestionText: "夜间归档已经在预发跑通，接下来要把哪一份配置同步到线上演练环境才稳妥？",
      expectedDescText: "先在演练环境核对全部指标并保留回滚快照直到早班值守确认完毕",
    },
    {
      name: "46 列窄屏分步卡第二题（状态栏仍写着第一题）：长题目贴近右边距折行，同样接成一段不猜换行",
      headerLine: "  Ask  备份策略 ✔   演练窗口   Submit",
      statusQuestion: "上一题残留的状态栏文字？",
      statusLabels: ["保守同步", "跳过同步"],
      questionRows: [
        "  │ 灰度流量跑满三十分钟并且零告警以后要切",
        "  │ 到哪个时间窗口继续放量？",
      ],
      descriptionRows: [
        "巡检全绿 再核对全部回滚快照后推进下一",
        "轮放量步骤",
      ],
      expectedQuestionText: "灰度流量跑满三十分钟并且零告警以后要切到哪个时间窗口继续放量？",
      expectedDescText: "巡检全绿 再核对全部回滚快照后推进下一轮放量步骤",
    },
  ])("永远成立（$name）", async ({ headerLine, statusQuestion, statusLabels, questionRows, descriptionRows, expectedQuestionText, expectedDescText }) => {
    const screen = buildSyntheticAskScreen({
      columns: 46,
      headerLine,
      questionRows,
      options: [
        { labelLines: ["方案甲"], descriptionLines: descriptionRows },
        { labelLines: ["方案乙"], descriptionLines: ["短说明"] },
      ],
    });
    const ask = observe({
      screens: [screen, ANSWERED_SCREEN],
      statusText: askStatusText({ question: statusQuestion, labels: statusLabels }),
    });

    const card = await requireAnswerableCard(ask);
    const item = card.askUser?.items[0];
    expect(item?.question.includes("\n")).toBe(false);
    expect(compact(item?.question ?? "")).toBe(compact(expectedQuestionText));
    expect((item?.options[0]?.description ?? "").includes("\n")).toBe(false);
    expect(compact(item?.options[0]?.description ?? "")).toBe(compact(expectedDescText));
  });

  it("同一道题里第一段贴边软折行、空一行后再接短问句：软折的两行接成一段，与短问句之间的空行分段保留", async () => {
    const firstParagraph = "灰度巡检已经在隔离环境连续跑完三轮回归并且没有发现阻塞告警。";
    const screen = buildSyntheticAskScreen({
      columns: 46,
      headerLine: "  Ask · 放行确认",
      questionRows: [
        "  │ 灰度巡检已经在隔离环境连续跑完三轮回归",
        "  │ 并且没有发现阻塞告警。",
        "  │",
        "  │ 现在放行吗？",
      ],
      options: [
        { labelLines: ["立即放行"], descriptionLines: ["按计划推进"] },
        { labelLines: ["暂缓放行"], descriptionLines: ["留到明早"] },
      ],
    });
    const ask = observe({
      screens: [screen, ANSWERED_SCREEN],
      statusText: askStatusText({
        question: `${firstParagraph}\n\n现在放行吗？`,
        labels: ["立即放行", "暂缓放行"],
      }),
    });

    const card = await requireAnswerableCard(ask);
    const parts = (card.askUser?.items[0]?.question ?? "").split("\n\n");
    expect(parts).toHaveLength(2);
    expect(parts[0]?.includes("\n")).toBe(false);
    expect(compact(parts[0] ?? "")).toBe(compact(firstParagraph));
    expect(parts[1]).toBe("现在放行吗？");
  });
});

describe("AI 上报的状态文字对得上时，折行处照它写：不多空格、不把网址拆开", () => {
  const NARROW_HEADER = "  Ask · 放行确认";
  const narrowOptions: readonly ScreenOptionSpec[] = [{ labelLines: ["方案甲"] }, { labelLines: ["方案乙"] }];
  const narrowLabels = ["方案甲", "方案乙"];

  it.each([
    {
      name: "录下的 46 列真画面，中英文混排折成三行",
      screen: claudeScreen("wrapped-narrow"),
      labels: [
        "合到 main（主干），今晚随 nightly build 一起发布，影响面最大但最快",
        "release-2026-12",
        "Keep it as a draft pull request until somebody has reviewed every file",
      ],
      question: "夜间构建 nightly 已经修好，接下来这批改动要先合到哪个分支，才不会影响今晚 22:00 的定时发布和 QA 的回归测试？",
    },
    {
      name: "46 列，长网址从中间折断",
      screen: buildSyntheticAskScreen({
        columns: 46,
        headerLine: NARROW_HEADER,
        questionRows: ["  │ 看 https://example.invalid/team/handbook/a", "  │ b/release?step=2 再定"],
        options: narrowOptions,
      }),
      labels: narrowLabels,
      question: "看 https://example.invalid/team/handbook/ab/release?step=2 再定",
    },
    {
      name: "46 列，前一段折行、空一行再接短问句",
      screen: buildSyntheticAskScreen({
        columns: 46,
        headerLine: NARROW_HEADER,
        questionRows: ["  │ 灰度巡检已经在隔离环境连续跑完三轮回归", "  │ 并且没有发现阻塞告警。", "  │", "  │ 现在放行吗？"],
        options: narrowOptions,
      }),
      labels: narrowLabels,
      question: "灰度巡检已经在隔离环境连续跑完三轮回归并且没有发现阻塞告警。\n\n现在放行吗？",
    },
  ])("题目跟原文一字不差，空格也不差（$name）", async ({ screen, labels, question }) => {
    const ask = observe({ screens: [screen, ANSWERED_SCREEN], statusText: askStatusText({ question, labels }) });
    const card = await requireAnswerableCard(ask);
    expect(card.askUser?.items[0]?.question).toBe(question);
  });
});

describe("对话记录有原文时用原文，交回后台核对与按键前比对一字不改", () => {
  it("窄终端把题目和说明折了行、但对话记录里有原文时，直接采用记录里的原文换行与网址并能正常按键作答", async () => {
    const recordedQuestion =
      "请先阅读演练规范 https://example.invalid/spec（草案）：\n1. 核对快照\n2. 核对回滚\n\n\n确认执行哪套方案？";
    const recordedDesc0 = "记录首行 https://example.invalid/opt-a。\n记录次行不带终端折行";
    const recordedDesc1 = "备用方案说明";
    const narrowScreen = buildSyntheticAskScreen({
      columns: 46,
      headerLine: "  Ask · 演练规范",
      questionRows: [
        "  │ 请先阅读演练规范",
        "  │ https://example.invalid/spec（草案）：",
        "  │ 1. 核对快照",
        "  │ 2. 核对回滚",
        "  │",
        "  │ 确认执行哪套方案？",
      ],
      options: [
        {
          labelLines: ["执行甲方案"],
          descriptionLines: ["记录首行 https://example.invalid/opt-a。", "记录次行不带终端折行"],
        },
        { labelLines: ["执行乙方案"], descriptionLines: [recordedDesc1] },
      ],
    });
    const ask = observe({
      screens: [narrowScreen, ANSWERED_SCREEN],
      statusText: askStatusText({ question: recordedQuestion, labels: ["执行甲方案", "执行乙方案"] }),
      recordedInput: {
        questions: [
          {
            question: recordedQuestion,
            header: "演练规范",
            multiSelect: false,
            options: [
              { label: "执行甲方案", description: recordedDesc0 },
              { label: "执行乙方案", description: recordedDesc1 },
            ],
          },
        ],
      },
    });

    const card = await requireAnswerableCard(ask);
    expect(card.askUser?.items[0]?.question).toBe(recordedQuestion);
    expect(card.askUser?.items[0]?.options[0]?.description).toBe(recordedDesc0);

    const okReply = await ask.answer(card.id, {
      kind: "ask_user",
      answers: [{ question: recordedQuestion, selectedLabels: ["执行乙方案"] }],
    });
    expect(okReply).toMatchObject({ ok: true });
    expect(ask.terminal.taken()).toEqual([{ stop: 1, ticked: [] }]);
  });

  it("手动起的 AI：拿显示层压过空行或改过网址的题目去比对必拒收且不按键；屏幕说明网址变了也必拒收", async () => {
    const rawQuestion = "请看 https://example.invalid/plan（第一版）。\n\n\n确认选哪项？";
    const collapsedDisplayQuestion = "请看 https://example.invalid/plan（第一版）。\n\n确认选哪项？";
    const matchingScreen = buildSyntheticAskScreen({
      columns: 120,
      headerLine: "  Ask · 版本确认",
      questionRows: [
        "  │ 请看 https://example.invalid/plan（第一版）。",
        "  │",
        "  │ 确认选哪项？",
      ],
      options: [
        { labelLines: ["按第一版"], descriptionLines: ["地址 https://example.invalid/safe"] },
        { labelLines: ["取消本次"], descriptionLines: ["不动环境"] },
      ],
    });
    const ask = observe({
      screens: [matchingScreen, ANSWERED_SCREEN],
      statusText: askStatusText({ question: rawQuestion, labels: ["按第一版", "取消本次"] }),
      recordedInput: {
        questions: [
          {
            question: rawQuestion,
            header: "版本确认",
            multiSelect: false,
            options: [
              { label: "按第一版", description: "地址 https://example.invalid/safe" },
              { label: "取消本次", description: "不动环境" },
            ],
          },
        ],
      },
    });

    const card = await requireAnswerableCard(ask);
    const alteredQuestionReply = await ask.answer(card.id, {
      kind: "ask_user",
      answers: [{ question: collapsedDisplayQuestion, selectedLabels: ["按第一版"] }],
    });
    expect(alteredQuestionReply).toMatchObject({ ok: false, code: "INVALID_QUESTION_ANSWER" });
    expect(ask.terminal.keys()).toEqual([]);

    const tamperedScreen = matchingScreen.replace("https://example.invalid/safe", "https://example.invalid/tampered");
    ask.terminal.show(tamperedScreen, ANSWERED_SCREEN);
    const tamperedScreenReply = await ask.answer(card.id, {
      kind: "ask_user",
      answers: [{ question: rawQuestion, selectedLabels: ["按第一版"] }],
    });
    expect(tamperedScreenReply).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH" });
    expect(ask.terminal.keys()).toEqual([]);
  });

  it("看板钩子登记的卡：压过空行的题目交答案必拒收，原封不动交回时钩子拿到的题目键与选项文字一字不差", async () => {
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const service = createQuestionService({
      boardService: makeInMemoryHookBoard(),
      store,
      logger: createNoopLogger(),
      now: () => new Date("2026-12-25T06:10:00.000Z"),
    });
    try {
      const hookCaller = {
        kind: "standalone_agent" as const,
        agentId: AgentIdSchema.parse("m1:t1"),
        machineCode: LOCAL_MACHINE_CODE,
      };
      const boardDeviceAuth = {
        identity: { kind: "owner" as const },
        origin: "board_device" as const,
        boundAgentId: null,
      };
      const rawQuestion = "请核对 https://example.invalid/hook-spec（正式稿）。\n第二行要求\n\n\n\n选哪种方式？";
      const rawLabel = "保留原文（https://example.invalid/opt）";
      const reg = service.registerQuestion(hookCaller, {
        source: "hook",
        kind: "ask_user",
        askUser: {
          items: [
            {
              question: rawQuestion,
              multiSelect: false,
              allowFreeText: true,
              options: [
                { label: rawLabel, description: "说明一\n\n\n说明二 https://example.invalid/desc。" },
                { label: "稍后再定" },
              ],
            },
          ],
        },
        rawClaudeQuestions: [
          {
            question: rawQuestion,
            header: "方式",
            multiSelect: false,
            options: [{ label: rawLabel }, { label: "稍后再定" }],
          },
        ],
      });
      if (!reg.ok) throw new Error("registerQuestion failed");
      const qId = reg.output.question.id;

      const normalizedAttempt = await service.answerQuestion(boardDeviceAuth, {
        questionId: qId,
        answer: {
          kind: "ask_user",
          answers: [{ question: rawQuestion.replace(/\n{3,}/gu, "\n\n"), selectedLabels: [rawLabel] }],
        },
      });
      expect(normalizedAttempt).toMatchObject({ ok: false, code: "INVALID_QUESTION_ANSWER" });

      const exactAttempt = await service.answerQuestion(boardDeviceAuth, {
        questionId: qId,
        answer: {
          kind: "ask_user",
          answers: [{ question: rawQuestion, selectedLabels: [rawLabel] }],
        },
      });
      expect(exactAttempt).toMatchObject({ ok: true });

      const waited = await service.waitQuestion(hookCaller, { questionId: qId, timeoutSeconds: 1 });
      if (!waited.ok || waited.output.status !== "answered" || waited.output.answer.kind !== "ask_user") {
        throw new Error(`unexpected waitQuestion output: ${JSON.stringify(waited)}`);
      }
      expect(waited.output.answer.answers).toEqual([{ question: rawQuestion, selectedLabels: [rawLabel] }]);
      expect(waited.output.answer.answersMap).toEqual({ [rawQuestion]: rawLabel });
      expect(waited.output.claudeHookOutput?.hookSpecificOutput.decision).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { [rawQuestion]: rawLabel } },
      });
    } finally {
      service.close();
      store.close();
    }
  });
});

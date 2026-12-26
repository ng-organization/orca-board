import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationSessionIdSchema,
  OutputRefIdSchema,
  parseJson,
  type ConversationBlock,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createAgyConversationReader } from "./agy-reader.ts";
import type { OutputSourceRef, ParseLineContext } from "./conversation-types.ts";
import { createLocalFileSliceReader } from "./local-file-slice-reader.ts";
import { extractObservedQuestionFromBlocks } from "./observed-question-extractor.ts";

const SESSION_ID = ConversationSessionIdSchema.parse("sess-agy-ask-2031");
const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeCtx(overrides?: Partial<ParseLineContext>): {
  readonly ctx: ParseLineContext;
  readonly refs: OutputSourceRef[];
} {
  const refs: OutputSourceRef[] = [];
  let seq = 0;
  const ctx: ParseLineContext = {
    sessionId: SESSION_ID,
    byteOffset: 0,
    filePath: "/tmp/fake/transcript.jsonl",
    fullFilePath: null,
    homeDir: "/home/dev",
    registerOutput(ref: OutputSourceRef) {
      refs.push(ref);
      seq += 1;
      return OutputRefIdSchema.parse(`out-${String(seq)}`);
    },
    ...overrides,
  };
  return { ctx, refs };
}

function makeToolCallLine(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  extra?: Readonly<Record<string, unknown>>,
): string {
  return JSON.stringify({
    step_index: 3,
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    created_at: "2026-12-20T09:00:00.000Z",
    tool_calls: [{ id: "agy_tc_ask_1", name: toolName, args }],
    ...extra,
  });
}

function parseFirstToolCallBlock(
  line: string,
  ctx: ParseLineContext,
): Extract<ConversationBlock, { readonly kind: "tool_call" }> {
  const effects = createAgyConversationReader().parseLine(line, ctx);
  for (const effect of effects) {
    if (effect.kind === "append" && effect.block.kind === "tool_call") {
      return effect.block;
    }
  }
  throw new Error("expected an appended tool_call block");
}

function readRawQuestionsField(
  block: Extract<ConversationBlock, { readonly kind: "tool_call" }>,
): unknown {
  if (block.inputPreview === null) {
    throw new Error("expected non-null inputPreview");
  }
  const parsed = parseJson(block.inputPreview, z.record(z.string(), z.unknown()));
  return parsed["questions"];
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("真实写法：questions 是 JSON 文字时解开并原样认出题目、选项与单选标记", () => {
  const { ctx } = makeCtx();
  const payload = [
    {
      question: "这次改动先上预发环境还是直接发正式？",
      is_multi_select: false,
      options: ["先上预发验证", "直接发正式"],
    },
  ];
  const block = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", { questions: JSON.stringify(payload) }),
    ctx,
  );
  expect(extractObservedQuestionFromBlocks([block])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "这次改动先上预发环境还是直接发正式？",
          multiSelect: false,
          allowFreeText: true,
          options: [{ label: "先上预发验证" }, { label: "直接发正式" }],
        },
      ],
    },
  });
});

it("兼容守卫：questions 已经是数组时照旧认得题目与选项", () => {
  const { ctx } = makeCtx();
  const block = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", {
      questions: [
        {
          question: "旧配置要保留还是删掉？",
          options: ["保留旧配置", "删掉旧配置"],
        },
      ],
    }),
    ctx,
  );
  expect(extractObservedQuestionFromBlocks([block])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "旧配置要保留还是删掉？",
          multiSelect: false,
          allowFreeText: true,
          options: [{ label: "保留旧配置" }, { label: "删掉旧配置" }],
        },
      ],
    },
  });
});

it("一次问两题：questions 文字里含单选和多选两题时都一字不差认出", () => {
  const { ctx } = makeCtx();
  const payload = [
    {
      question: "第一题：先修哪一块？",
      is_multi_select: false,
      options: ["列表刷新", "筛选栏宽度"],
    },
    {
      question: "第二题：顺带补哪些检查？",
      is_multi_select: true,
      options: ["单元测试", "手机布局", "文案校对"],
    },
  ];
  const block = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", { questions: JSON.stringify(payload) }),
    ctx,
  );
  expect(extractObservedQuestionFromBlocks([block])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "第一题：先修哪一块？",
          multiSelect: false,
          allowFreeText: true,
          options: [{ label: "列表刷新" }, { label: "筛选栏宽度" }],
        },
        {
          question: "第二题：顺带补哪些检查？",
          multiSelect: true,
          allowFreeText: true,
          options: [
            { label: "单元测试" },
            { label: "手机布局" },
            { label: "文案校对" },
          ],
        },
      ],
    },
  });
});

it("没有选项：questions 文字里省略 options 或为空数组时照样认出题目且选项为空", () => {
  const { ctx } = makeCtx();
  const omitted = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", {
      questions: JSON.stringify([{ question: "你希望新标题怎么写？" }]),
    }),
    ctx,
  );
  const emptyList = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", {
      questions: JSON.stringify([
        { question: "还有别的约束要补吗？", options: [] },
      ]),
    }),
    ctx,
  );
  expect(extractObservedQuestionFromBlocks([omitted])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "你希望新标题怎么写？",
          multiSelect: false,
          allowFreeText: true,
          options: [],
        },
      ],
    },
  });
  expect(extractObservedQuestionFromBlocks([emptyList])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "还有别的约束要补吗？",
          multiSelect: false,
          allowFreeText: true,
          options: [],
        },
      ],
    },
  });
});

it("选项和题目带引号、反斜杠与换行时，解开后逐字一致", () => {
  const { ctx } = makeCtx();
  const questionText = "文案里写 \"立即生效\" 还是 '稍后生效'？\n请选一种写法";
  const firstOption = "\"保持原样\"\n先观察一轮";
  const secondOption = "改成 '新文案'\n保留 \\ 转义示例";
  const thirdLabel = "带说明的 \"选项\"\n第二行";
  const thirdDesc = "说明里的 '单引号'\n和换行";
  const payload = [
    {
      question: questionText,
      is_multi_select: false,
      options: [
        firstOption,
        secondOption,
        { label: thirdLabel, description: thirdDesc },
      ],
    },
  ];
  const block = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", { questions: JSON.stringify(payload) }),
    ctx,
  );
  expect(extractObservedQuestionFromBlocks([block])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: questionText,
          multiSelect: false,
          allowFreeText: true,
          options: [
            { label: firstOption },
            { label: secondOption },
            { label: thirdLabel, description: thirdDesc },
          ],
        },
      ],
    },
  });
});

it("守门：questions 文字不是合法 JSON 时原样留着、不猜、认不出题卡", () => {
  const { ctx } = makeCtx();
  const brokenJson = "[{\"question\":\"被截断的题目\",\"options\":[\"先上预发\"";
  const block = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", { questions: brokenJson }),
    ctx,
  );
  expect(readRawQuestionsField(block)).toBe(brokenJson);
  expect(extractObservedQuestionFromBlocks([block])).toBeNull();
});

it("守门：合法 JSON 但非数组、双层转义或字段不合规时不出可认题卡", () => {
  const { ctx } = makeCtx();
  const nonArrayPayloads = [
    "{\"question\":\"单个对象\",\"options\":[\"甲\",\"乙\"]}",
    "\"只是一段文字\"",
    "123",
    "null",
    "true",
    JSON.stringify(
      JSON.stringify([{ question: "双层转义的题目？", options: ["甲", "乙"] }]),
    ),
  ];
  for (const raw of nonArrayPayloads) {
    const block = parseFirstToolCallBlock(
      makeToolCallLine("ask_question", { questions: raw }),
      ctx,
    );
    expect(readRawQuestionsField(block), raw).toBe(raw);
    expect(extractObservedQuestionFromBlocks([block]), raw).toBeNull();
  }
  const invalidItemArrayPayloads = [
    "[]",
    "[{\"options\":[\"甲\",\"乙\"]}]",
    "[{\"question\":\"\",\"options\":[\"甲\",\"乙\"]}]",
    "[{\"question\":\"选项类型不对\",\"options\":[123]}]",
  ];
  for (const raw of invalidItemArrayPayloads) {
    const block = parseFirstToolCallBlock(
      makeToolCallLine("ask_question", { questions: raw }),
      ctx,
    );
    expect(extractObservedQuestionFromBlocks([block]), raw).toBeNull();
  }
});

it("兼容：tc.arguments 写法中的 questions 文字照样解开并认出", () => {
  const { ctx } = makeCtx();
  const payload = [
    {
      question: "走 arguments 字段时能认出吗？",
      is_multi_select: false,
      options: ["可以", "不行"],
    },
  ];
  const line = JSON.stringify({
    step_index: 4,
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    created_at: "2026-12-20T09:00:00.000Z",
    tool_calls: [
      {
        id: "agy_tc_ask_arguments",
        name: "ask_question",
        arguments: { questions: JSON.stringify(payload) },
      },
    ],
  });
  const block = parseFirstToolCallBlock(line, ctx);
  expect(extractObservedQuestionFromBlocks([block])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "走 arguments 字段时能认出吗？",
          multiSelect: false,
          allowFreeText: true,
          options: [{ label: "可以" }, { label: "不行" }],
        },
      ],
    },
  });
});

it("截断引用：同一 PLANNER_RESPONSE 内 tool_calls[1] 取全时按 toolCallIndex 认出对应题目", async () => {
  const dir = makeTempDir("orca-agy-ask-full-idx1-");
  const fullPath = join(dir, "transcript_full.jsonl");
  const payload = [
    {
      question: "第二个工具调用里的题，要选哪个？",
      is_multi_select: true,
      options: ["选项甲", "选项乙"],
    },
  ];
  const makeMultiCallLine = (secondArgs: Readonly<Record<string, unknown>>, extra?: Readonly<Record<string, unknown>>): string =>
    JSON.stringify({
      step_index: 7,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: "2026-12-20T09:01:00.000Z",
      tool_calls: [
        { id: "agy_tc_other_0", name: "custom_note", args: { text: "先记录" } },
        { id: "agy_tc_ask_1", name: "ask_question", args: secondArgs },
      ],
      ...extra,
    });
  writeFileSync(fullPath, `${makeMultiCallLine({ questions: JSON.stringify(payload) })}\n`, "utf8");
  const agy = createAgyConversationReader();
  const { ctx, refs } = makeCtx({ fullFilePath: fullPath });
  const effects = agy.parseLine(
    makeMultiCallLine(
      { questions: "[{\"question\":\"第二个工具" },
      { truncated_fields: ["tool_calls"] },
    ),
    ctx,
  );
  const toolBlocks = effects.flatMap((effect) =>
    effect.kind === "append" && effect.block.kind === "tool_call" ? [effect.block] : [],
  );
  const secondBlock = toolBlocks[1];
  if (secondBlock === undefined) throw new Error("expected second tool_call block");
  expect(secondBlock.inputTruncated).toBe(true);
  const secondRef = refs[1];
  expect(secondRef).toMatchObject({
    kind: "agy_full_line",
    stepIndex: 7,
    field: "tool_input",
    toolCallIndex: 1,
  });
  const resolved = await agy.resolveFullOutput?.(
    secondRef ?? { kind: "inline", sessionId: SESSION_ID, content: "" },
    createLocalFileSliceReader(),
    "/home/dev",
  );
  expect(resolved).not.toBeNull();
  expect(extractObservedQuestionFromBlocks([secondBlock], () => resolved ?? null)).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "第二个工具调用里的题，要选哪个？",
          multiSelect: true,
          allowFreeText: true,
          options: [{ label: "选项甲" }, { label: "选项乙" }],
        },
      ],
    },
  });
});

it("守门：questions JSON 串内含 __proto__ 和 constructor 键时不污染原型链且题目选项正常提取", () => {
  const { ctx } = makeCtx();
  const rawQuestions =
    "[{\"question\":\"含特殊键的题目？\",\"options\":[\"甲\",\"乙\"],\"__proto__\":{\"pollutedAskProto\":true},\"constructor\":{\"prototype\":{\"pollutedAskCtor\":true}}}]";
  const block = parseFirstToolCallBlock(
    makeToolCallLine("ask_question", { questions: rawQuestions }),
    ctx,
  );
  expect(Object.hasOwn(Object.prototype, "pollutedAskProto")).toBe(false);
  expect(Object.hasOwn(Object.prototype, "pollutedAskCtor")).toBe(false);
  expect(extractObservedQuestionFromBlocks([block])).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "含特殊键的题目？",
          multiSelect: false,
          allowFreeText: true,
          options: [{ label: "甲" }, { label: "乙" }],
        },
      ],
    },
  });
  expect(Object.hasOwn(Object.prototype, "pollutedAskProto")).toBe(false);
  expect(Object.hasOwn(Object.prototype, "pollutedAskCtor")).toBe(false);
});

it("守门：其他工具名带的 questions 文字原样保留，不解开", () => {
  const { ctx } = makeCtx();
  const raw = JSON.stringify([{ question: "不是提问工具", options: ["甲"] }]);
  const block = parseFirstToolCallBlock(
    makeToolCallLine("custom_note", { questions: raw }),
    ctx,
  );
  expect(readRawQuestionsField(block)).toBe(raw);
});

it("截断引用：truncated_fields 含 tool_calls 且全文文件可读时，取全后照样认出题目与选项", async () => {
  const dir = makeTempDir("orca-agy-ask-full-");
  const fullPath = join(dir, "transcript_full.jsonl");
  const payload = [
    {
      question: "日志里被截断的那道题，要按哪个方案做？",
      is_multi_select: false,
      options: ["方案甲：先修最小范围", "方案乙：一起重整"],
    },
  ];
  writeFileSync(
    fullPath,
    `${makeToolCallLine("ask_question", { questions: JSON.stringify(payload) })}\n`,
    "utf8",
  );
  const agy = createAgyConversationReader();
  const { ctx, refs } = makeCtx({ fullFilePath: fullPath });
  const block = parseFirstToolCallBlock(
    makeToolCallLine(
      "ask_question",
      { questions: "[{\"question\":\"日志里被截断" },
      { truncated_fields: ["tool_calls"] },
    ),
    ctx,
  );
  expect(block.inputTruncated).toBe(true);
  const firstRef = refs[0];
  expect(firstRef).toMatchObject({
    kind: "agy_full_line",
    stepIndex: 3,
    field: "tool_input",
    toolCallIndex: 0,
  });
  const resolved = await agy.resolveFullOutput?.(
    firstRef ?? { kind: "inline", sessionId: SESSION_ID, content: "" },
    createLocalFileSliceReader(),
    "/home/dev",
  );
  expect(resolved).not.toBeNull();
  expect(
    extractObservedQuestionFromBlocks([block], () => resolved ?? null),
  ).toEqual({
    kind: "ask_user",
    askUser: {
      items: [
        {
          question: "日志里被截断的那道题，要按哪个方案做？",
          multiSelect: false,
          allowFreeText: true,
          options: [
            { label: "方案甲：先修最小范围" },
            { label: "方案乙：一起重整" },
          ],
        },
      ],
    },
  });
});

it("守门：truncated_fields 含 tool_calls 但全文取不全时，截断预览当认不出", async () => {
  const truncatedPreview = "[{\"question\":\"只剩半截";
  const { ctx: noFileCtx } = makeCtx({ fullFilePath: null });
  const noFileBlock = parseFirstToolCallBlock(
    makeToolCallLine(
      "ask_question",
      { questions: truncatedPreview },
      { truncated_fields: ["tool_calls"] },
    ),
    noFileCtx,
  );
  expect(extractObservedQuestionFromBlocks([noFileBlock])).toBeNull();

  const missingPath = join(makeTempDir("orca-agy-ask-miss-"), "missing.jsonl");
  const { ctx: missingCtx, refs } = makeCtx({ fullFilePath: missingPath });
  const missingBlock = parseFirstToolCallBlock(
    makeToolCallLine(
      "ask_question",
      { questions: truncatedPreview },
      { truncated_fields: ["tool_calls"] },
    ),
    missingCtx,
  );
  const agy = createAgyConversationReader();
  const resolved = await agy.resolveFullOutput?.(
    refs[0] ?? { kind: "inline", sessionId: SESSION_ID, content: "" },
    createLocalFileSliceReader(),
    "/home/dev",
  );
  expect(resolved).toBeNull();
  expect(
    extractObservedQuestionFromBlocks([missingBlock], () => resolved ?? null),
  ).toBeNull();
});

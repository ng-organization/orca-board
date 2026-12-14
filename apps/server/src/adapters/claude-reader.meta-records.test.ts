import { randomUUID } from "node:crypto";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { ConversationOutputStore } from "../service/conversation-output-store.ts";
import {
  applyJsonlLinesToState,
  createBlockStreamState,
  type BlockStreamState,
} from "../service/conversation-parser.ts";
import { createClaudeConversationReader } from "./claude-reader.ts";

// #346 验收测试：现版 Claude Code 每轮都写的元数据记录，不应在对话页里冒出「有 1 段看不懂」。
// 样本照本机现版 Claude Code（2.1.326）写出的真实对话记录的字段结构脱敏而成：只留字段结构，
// 所有值都是无害占位（UUID 全零编号；哈希、签名、路径、模型名、正文都是占位字符串）。
// 测试只看读取器读完记录后得到的块：有没有「看不懂」、交办人的话和 AI 回复在不在、先后顺序。

const SESSION_ID = ConversationSessionIdSchema.parse("sess-346-sample");
const AGENT_ID = "m1:t1";
const SID = "00000000-0000-4000-8000-000000000000";
const VERSION = "2.1.326";
const OWNER_TEXT = "Placeholder question from the owner.";
const REPLY_TEXT = "Placeholder reply from the assistant.";

type SampleRecord = Readonly<Record<string, unknown>>;

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ts = (second: number): string => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;

const ENVELOPE = {
  isSidechain: false, userType: "external", entrypoint: "cli",
  cwd: "/workspace/example-project", sessionId: SID, version: VERSION, gitBranch: "main",
};

function envelope(n: number, parent: number | null, second: number): SampleRecord {
  return { ...ENVELOPE, parentUuid: parent === null ? null : uuid(parent), uuid: uuid(n), timestamp: ts(second) };
}

// —— 每轮开头、回复前、回复后都会出现的那一串元数据（mode / permission-mode / session-owner / atis-latch）——
function turnMeta(leaf: number): readonly SampleRecord[] {
  return [
    { type: "last-prompt", lastPrompt: "placeholder", leafUuid: uuid(leaf), sessionId: SID },
    { type: "mode", mode: "normal", sessionId: SID },
    { type: "permission-mode", permissionMode: "default", sessionId: SID },
    { type: "session-owner", accountUuid: uuid(91), organizationUuid: uuid(92), sessionId: SID },
    { type: "atis-latch", atis: "", sessionId: SID },
  ];
}

const LEAD_META: readonly SampleRecord[] = [
  ...turnMeta(90),
  {
    type: "file-history-snapshot", messageId: uuid(1), isSnapshotUpdate: false,
    snapshot: { messageId: uuid(1), trackedFileBackups: {}, timestamp: ts(0) },
  },
];

const OWNER_RECORD: SampleRecord = {
  ...envelope(1, null, 1), type: "user", promptId: uuid(80),
  message: { role: "user", content: OWNER_TEXT },
  permissionMode: "default", origin: { kind: "human" }, promptSource: "typed", turnOrigin: "human",
  turnPromptId: uuid(80), turnPosition: { promptIndex: 0, turnIndex: 0 },
};

const SYS = { rendered: [{ content: "placeholder rendered text" }], renderedRole: "system" };
const USR = { ...SYS, renderedRole: "user" };
const ATTACHMENT_BODIES: readonly (readonly [SampleRecord, SampleRecord])[] = [
  [{
    type: "environment",
    snapshot: {
      workingDirectory: "/workspace/example-project", isWorktree: false, isGitRepo: false,
      additionalWorkingDirectories: [], platform: "linux", shell: "bash", osVersion: "placeholder",
      scratchpadDirectory: "/workspace/scratch",
    },
  }, SYS],
  [{ type: "model", identity: { modelId: "placeholder-model", marketingName: "Placeholder", knowledgeCutoff: "placeholder" }, text: "placeholder" }, SYS],
  [{ type: "deferred_tools_delta", addedNames: ["PlaceholderTool"], addedLines: ["PlaceholderTool"], removedNames: [], wireHiddenNames: [], readdedNames: [], pendingMcpServers: [], failedMcpServers: [] }, SYS],
  [{ type: "agent_listing_delta", addedTypes: ["placeholder"], addedLines: ["placeholder"], builtInTypes: ["placeholder"], builtInPluginTypes: [], removedTypes: [], isInitial: true, showConcurrencyNote: true }, SYS],
  [{ type: "mcp_instructions_delta", addedNames: ["placeholder"], addedBlocks: ["placeholder"], removedNames: [] }, SYS],
  [{ type: "skill_listing", content: "placeholder", skillCount: 1, isInitial: true, names: ["placeholder"], digests: ["placeholder"] }, SYS],
  [{ type: "command_permissions", allowedTools: [] }, {}],
  [{ type: "hook_additional_context", content: ["placeholder"], hookName: "SessionStart", toolUseID: "SessionStart", hookEvent: "SessionStart" }, SYS],
  [{ type: "instructions", files: [{ path: "placeholder.md", type: "User", content: "placeholder" }] }, USR],
  [{ type: "session_context", context: { userEmail: "placeholder", gitStatus: "placeholder" } }, USR],
  [{ type: "date", date: "2026-01-01" }, SYS],
  [{ type: "credential_org", organizationUuid: uuid(92) }, {}],
  [{ type: "prompt_snapshot", systemPrompt: ["placeholder"], reminderFold: false, echoWireToolInputs: true, contextRendering: "announced" }, {}],
];
const ATTACHMENTS: readonly SampleRecord[] = ATTACHMENT_BODIES.map(([body, extra], i) => ({
  ...envelope(2 + i, 1 + i, 2), type: "attachment", attachment: body, ...extra,
}));

const API_REQUEST: SampleRecord = {
  type: "api-request", sessionId: SID, id: uuid(70), timestamp: ts(3), version: VERSION,
  querySource: "repl_main_thread", shapeHash: "placeholder-shape-hash",
  params: { model: "placeholder-model", max_tokens: 1024, thinking: { type: "adaptive", display: "summarized" } },
  keep: 0, tail: ["placeholder-blob-hash"], cacheControl: [], requestDigest: "placeholder-digest",
};

const REQUEST_META: readonly SampleRecord[] = [
  {
    type: "api-request-shape", sessionId: SID, shapeHash: "placeholder-shape-hash", timestamp: ts(3), version: VERSION,
    shape: {
      system: [{ type: "text", text: "placeholder" }],
      tools: [{ name: "PlaceholderTool", description: "placeholder", input_schema: { type: "object", properties: {} }, eager_input_streaming: true }],
    },
  },
  {
    type: "api-request-blob", sessionId: SID, hash: "placeholder-blob-hash",
    message: { role: "user", content: [{ type: "text", text: "placeholder" }] },
  },
  API_REQUEST,
  { type: "last-prompt", lastPrompt: "placeholder", leafUuid: uuid(1), sessionId: SID },
  { type: "tools-used", tools: [], sessionId: SID },
];

function assistantRecord(n: number, second: number, content: readonly SampleRecord[], stop: string | null): SampleRecord {
  return {
    ...envelope(n, n - 1, second), type: "assistant",
    message: {
      model: "placeholder-model", id: "msg_placeholder", type: "message", role: "assistant", content,
      container: null, stop_reason: stop, stop_sequence: null,
      usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
    },
    requestId: "req_placeholder", requestedModel: "placeholder-model", apiBlockIndex: 0, madeBy: "model", session_id: SID,
  };
}

const THINKING_RECORD = assistantRecord(15, 4, [{ type: "thinking", thinking: "", signature: "placeholder-signature" }], null);
const BEFORE_REPLY_META: readonly SampleRecord[] = [{ ...API_REQUEST, id: uuid(71) }, ...turnMeta(15)];
const REPLY_RECORD = assistantRecord(16, 5, [{ type: "text", text: REPLY_TEXT }], "end_turn");

const TAIL_META: readonly SampleRecord[] = [
  { type: "ai-title", aiTitle: "Placeholder title", sessionId: SID },
  {
    ...envelope(17, 16, 6), type: "system", subtype: "stop_hook_summary", hookCount: 1,
    hookInfos: [{ command: "placeholder", durationMs: 1 }], hookErrors: [], hookAdditionalContext: [],
    preventedContinuation: false, stopReason: "", hasOutput: false, level: "suggestion", toolUseID: uuid(60),
  },
  { ...envelope(18, 17, 6), type: "system", subtype: "turn_duration", durationMs: 1000, messageCount: 2, isMeta: false },
  {
    type: "cost-state", totalCostUSD: 0, totalAPIDuration: 0, totalAPIDurationWithoutRetries: 0, totalToolDuration: 0,
    totalLinesAdded: 0, totalLinesRemoved: 0, totalDuration: 0, startTime: 0, modelUsage: {}, hasUnknownModelCost: false,
  },
  ...turnMeta(18),
];

/** 一段只问一句、不用工具的简单对话（现版 Claude Code 记录结构，脱敏）。 */
function simpleConversation(extra?: {
  readonly atStart?: SampleRecord;
  readonly afterOwner?: SampleRecord;
  readonly afterReply?: SampleRecord;
}): readonly SampleRecord[] {
  const optional = (rec: SampleRecord | undefined): readonly SampleRecord[] => (rec === undefined ? [] : [rec]);
  return [
    ...optional(extra?.atStart), ...LEAD_META, OWNER_RECORD, ...optional(extra?.afterOwner),
    ...ATTACHMENTS, ...REQUEST_META, THINKING_RECORD, ...BEFORE_REPLY_META, REPLY_RECORD,
    ...optional(extra?.afterReply), ...TAIL_META,
  ];
}

function typeLabel(rec: SampleRecord): string {
  const type = String(rec["type"]);
  return type === "system" ? `system/${String(rec["subtype"])}` : type;
}

/** 把一份对话记录（JSONL 行）交给 Claude 读取器，返回读出来的块流状态。 */
function readTranscript(lines: readonly string[]): BlockStreamState {
  const state = createBlockStreamState();
  let offset = 0;
  const slices = lines.map((text) => {
    const startOffset = offset;
    offset += Buffer.byteLength(`${text}\n`, "utf8");
    return { text, startOffset, endOffset: offset, oversized: false };
  });
  applyJsonlLinesToState({
    lines: slices, state, reader: createClaudeConversationReader(), agentId: AGENT_ID, sessionId: SESSION_ID,
    filePath: "/tmp/fake/session.jsonl", fullFilePath: null, outputStore: new ConversationOutputStore(),
    deliveryMatcher: null, homeDir: "/home/dev", nowMs: 1000,
  });
  return state;
}

const readRecords = (records: readonly SampleRecord[]): BlockStreamState =>
  readTranscript(records.map((rec) => JSON.stringify(rec)));
const kindsOf = (records: readonly SampleRecord[]): readonly string[] =>
  readRecords(records).blocks.map((block) => block.kind);
const unseenTypeName = (): string => `orca-unseen-${randomUUID().slice(0, 8)}`;

function expectOnlyOwnerThenReply(records: readonly SampleRecord[]): void {
  const state = readRecords(records);
  expect(state.blocks.map((block) => block.kind)).toEqual(["owner_message", "assistant_reply"]);
  expect(state.blocks[0]).toMatchObject({ kind: "owner_message", text: OWNER_TEXT });
  expect(state.blocks[1]).toMatchObject({ kind: "assistant_reply", text: REPLY_TEXT });
}

it("#346 第1条：脱敏样本带齐现版元数据记录类型，逐条读都不出「看不懂」", () => {
  const sample = simpleConversation();
  const labels = sample.map(typeLabel);
  const required = [
    "atis-latch", "api-request", "api-request-blob", "api-request-shape", "session-owner", "mode",
    "permission-mode", "last-prompt", "tools-used", "file-history-snapshot", "attachment",
    "system/stop_hook_summary", "system/turn_duration",
  ];
  expect(required.filter((type) => !labels.includes(type))).toEqual([]);
  expect(labels.filter((label) => label === "attachment").length).toBeGreaterThanOrEqual(2);

  const unreadableTypes = sample.filter((rec) => kindsOf([rec]).includes("unreadable")).map(typeLabel);
  expect([...new Set(unreadableTypes)]).toEqual([]);
});

it("#346 第2条：只问一句、不用工具的简单对话，只读出交办人的话和 AI 回复，顺序对，没有「看不懂」", () => {
  const state = readRecords(simpleConversation());
  expect(state.blocks.map((block) => block.kind)).toEqual(["owner_message", "assistant_reply"]);
  expect(state.blocks[0]).toMatchObject({ kind: "owner_message", text: OWNER_TEXT });
  expect(state.blocks[1]).toMatchObject({ kind: "assistant_reply", text: REPLY_TEXT });
});

it("#346 第3条：样本里再加从没出现过的顶层记录类型（不带对话消息），也不出「看不懂」", () => {
  const bareUnseen: SampleRecord = { type: unseenTypeName(), sessionId: SID };
  const richUnseen: SampleRecord = {
    ...envelope(40, 1, 2), type: unseenTypeName(),
    payload: { flag: true, items: ["placeholder"], nested: { value: 1 } },
  };
  const lateUnseen: SampleRecord = { type: unseenTypeName(), version: VERSION, data: "placeholder" };

  expect(kindsOf([bareUnseen])).toEqual([]);
  expect(kindsOf([richUnseen])).toEqual([]);
  expect(kindsOf([lateUnseen])).toEqual([]);
  expectOnlyOwnerThenReply(simpleConversation({ atStart: bareUnseen, afterOwner: richUnseen, afterReply: lateUnseen }));
});

it("#346 第4条①：顶层类型不认识、但带着对话消息（message 里有 content）的记录，仍显示「看不懂」", () => {
  const unseenWithArray: SampleRecord = {
    ...envelope(41, 1, 3), type: unseenTypeName(),
    message: { role: "assistant", content: [{ type: "text", text: "placeholder hidden reply" }] },
  };
  const unseenWithString: SampleRecord = {
    type: unseenTypeName(), message: { role: "user", content: "placeholder hidden text" },
  };

  expect(kindsOf([unseenWithArray])).toEqual(["unreadable"]);
  expect(kindsOf([unseenWithString])).toEqual(["unreadable"]);
  expect(kindsOf([OWNER_RECORD, unseenWithArray, REPLY_RECORD])).toEqual([
    "owner_message", "unreadable", "assistant_reply",
  ]);
});

it("#346 第4条②：user / assistant 记录里内容格式读不懂，仍显示「看不懂」（现有行为）", () => {
  const badUser: SampleRecord = { ...OWNER_RECORD, message: { role: "user", content: 42 } };
  const badAssistant: SampleRecord = {
    ...REPLY_RECORD, message: { role: "assistant", content: { unexpected: "placeholder" } },
  };

  expect(kindsOf([badUser])).toEqual(["unreadable"]);
  expect(kindsOf([badAssistant])).toEqual(["unreadable"]);
  expect(kindsOf([OWNER_RECORD, badAssistant, REPLY_RECORD])).toEqual([
    "owner_message", "unreadable", "assistant_reply",
  ]);
});

it("#346 第4条③：整行不是合法 JSON，仍算「看不懂」（现有行为）", () => {
  const kindsOfLines = (lines: readonly string[]): readonly string[] =>
    readTranscript(lines).blocks.map((block) => block.kind);

  expect(kindsOfLines(['{"type":"user","message":{"content":"cut off'])).toEqual(["unreadable"]);
  expect(kindsOfLines(["not json at all"])).toEqual(["unreadable"]);
  expect(kindsOfLines([JSON.stringify(OWNER_RECORD), '{"type":"atis-latch","atis":', JSON.stringify(REPLY_RECORD)])).toEqual([
    "owner_message", "unreadable", "assistant_reply",
  ]);
});

it("#346 第5条（防改坏）：原来就不显示的元数据、isMeta、旁支记录照旧不出任何块", () => {
  const previouslyHidden: readonly SampleRecord[] = [
    { type: "agent-name", agentName: "placeholder", sessionId: SID },
    { type: "pr-link", prNumber: 1, prRepository: "example/repo", prUrl: "https://example.invalid/pr/1", timestamp: ts(7) },
    { type: "queue-operation", operation: "enqueue", timestamp: ts(7), content: "placeholder" },
    { type: "file-history-delta", messageId: uuid(1), snapshotMessageId: uuid(1), trackingPath: "placeholder.ts", backup: null, timestamp: ts(7) },
    { type: "derived-from", v: 1, sessions: [] },
    { type: "continued-in", continuedInSessionId: uuid(99), timestamp: ts(7) },
    { type: "bridge-session", bridgeSessionId: "placeholder", lastSequenceNum: 0, ownerAccountUuid: uuid(91), ownerOrganizationUuid: uuid(92) },
    { type: "data-flow-records", v: 1, records: [] },
    { type: "progress", data: { type: "placeholder" }, toolUseID: "placeholder", parentToolUseID: "placeholder" },
    { type: "summary", summary: "placeholder", leafUuid: uuid(1) },
    { ...OWNER_RECORD, isMeta: true, message: { role: "user", content: "placeholder meta text" } },
    { ...REPLY_RECORD, isSidechain: true },
  ];
  const leaking = previouslyHidden.filter((rec) => kindsOf([rec]).length > 0).map(typeLabel);
  expect(leaking).toEqual([]);
});

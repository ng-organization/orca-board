import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  OutboundMessageIdSchema,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createClaudeConversationReader } from "../adapters/claude-reader.ts";
import type { JsonlLineSlice } from "../adapters/jsonl-cursor-reader.ts";
import { ConversationOutputStore } from "./conversation-output-store.ts";
import {
  applyJsonlLinesToState,
  createBlockStreamState,
  type BlockStreamState,
} from "./conversation-parser.ts";
import { DeliveryMatcher } from "./delivery-matcher.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-609-parser");
const SID = "00000000-0000-4000-8000-000000000000";

function toSlices(records: readonly Readonly<Record<string, unknown>>[]): readonly JsonlLineSlice[] {
  let offset = 0;
  return records.map((rec) => {
    const text = JSON.stringify(rec);
    const startOffset = offset;
    offset += Buffer.byteLength(`${text}\n`, "utf8");
    return { text, startOffset, endOffset: offset, oversized: false };
  });
}

function runClaudeLines(params: {
  readonly records: readonly Readonly<Record<string, unknown>>[];
  readonly matcher: DeliveryMatcher;
}): {
  readonly state: BlockStreamState;
  readonly matchedDeliveries: readonly { readonly messageId: string; readonly matchedBlockId: string }[];
} {
  const state = createBlockStreamState();
  const applied = applyJsonlLinesToState({
    lines: toSlices(params.records),
    state,
    reader: createClaudeConversationReader(),
    agentId: AGENT_ID,
    sessionId: SESSION_ID,
    filePath: "/tmp/fake/session.jsonl",
    fullFilePath: null,
    outputStore: new ConversationOutputStore(),
    deliveryMatcher: params.matcher,
    homeDir: "/home/dev",
    nowMs: 2_000,
  });
  return { state, matchedDeliveries: applied.matchedDeliveries };
}

function buildAbsorbedMidTurnSequence(pastedPrompt: string): readonly Readonly<Record<string, unknown>>[] {
  return [
    {
      type: "user", timestamp: "2026-01-01T00:00:01.000Z", sessionId: SID, isSidechain: false,
      message: { role: "user", content: "Initial task request" },
    },
    {
      type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z",
      sessionId: SID, content: pastedPrompt,
    },
    {
      type: "assistant", timestamp: "2026-01-01T00:00:03.000Z", sessionId: SID, isSidechain: false,
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "echo ok" } }] },
    },
    {
      type: "user", timestamp: "2026-01-01T00:00:04.000Z", sessionId: SID, isSidechain: false,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok", is_error: false }] },
    },
    {
      type: "attachment", timestamp: "2026-01-01T00:00:04.500Z", sessionId: SID, isSidechain: false,
      attachment: {
        type: "queued_command",
        prompt: "<task-notification><task-id>bg-9</task-id><status>completed</status></task-notification>",
        origin: { kind: "task-notification" }, commandMode: "task-notification", timestamp: "2026-01-01T00:00:04.500Z",
      },
    },
    {
      type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: pastedPrompt,
      deliveryId: "deliv-9", commandUuid: "00000000-0000-4000-8000-000000000019",
      timestamp: "2026-01-01T00:00:05.000Z", sessionId: SID,
    },
    {
      type: "attachment", timestamp: "2026-01-01T00:00:05.100Z", sessionId: SID, isSidechain: false,
      attachment: {
        type: "queued_command", prompt: pastedPrompt, origin: { kind: "human" }, commandMode: "prompt",
        timestamp: "2026-01-01T00:00:02.000Z", delivery_id: "deliv-9", source_uuid: "00000000-0000-4000-8000-000000000019",
      },
    },
    {
      type: "assistant", timestamp: "2026-01-01T00:00:06.000Z", sessionId: SID, isSidechain: false,
      message: { role: "assistant", content: [{ type: "text", text: "Done handling both requests." }] },
    },
  ];
}

it("[AC-1] matches multiline <pasted_content> user messages (string & array) as read", () => {
  const matcher = new DeliveryMatcher("/home/dev");
  const msgId1 = OutboundMessageIdSchema.parse("msg:11111111aaaa");
  const msgId2 = OutboundMessageIdSchema.parse("msg:22222222bbbb");
  const sentText1 = "Intro\nFirst line <title>Demo</title>\nSecond line\nOutro";
  const sentText2 = "Array line 1\nArray line 2";

  matcher.track({
    messageId: msgId1, agentId: AGENT_ID, text: sentText1, stagedImagePaths: [],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_000,
  });
  matcher.track({
    messageId: msgId2, agentId: AGENT_ID, text: sentText2, stagedImagePaths: [],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_000,
  });

  const { state, matchedDeliveries } = runClaudeLines({
    matcher,
    records: [
      {
        type: "user", timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "user",
          content: 'Intro\n<pasted_content id="f0a6">First line <title>Demo</title>\nSecond line</pasted_content id="f0a6">\nOutro',
        },
      },
      {
        type: "user", timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: '<pasted_content id="f0a7">Array line 1\nArray line 2</pasted_content>' }],
        },
      },
    ],
  });

  expect(state.blocks).toHaveLength(2);
  expect(state.blocks[0]).toMatchObject({ kind: "owner_message", text: sentText1, deliveryState: "read", outboundMessageId: msgId1 });
  expect(state.blocks[1]).toMatchObject({ kind: "owner_message", text: sentText2, deliveryState: "read", outboundMessageId: msgId2 });
  expect(matchedDeliveries.map((hit) => hit.messageId)).toEqual([msgId1, msgId2]);
});

it("[AC-2] places absorbed mid-turn queued_command at read position, unwraps pasted content, matches read, and ignores task-notification", () => {
  const matcher = new DeliveryMatcher("/home/dev");
  const queuedMsgId = OutboundMessageIdSchema.parse("msg:33333333cccc");
  const queuedPlainText = "Mid-turn follow-up:\nCheck line A\nCheck line B <title>Item</title>";
  const pastedPrompt =
    'Mid-turn follow-up:\n<pasted_content id="m1">Check line A\nCheck line B <title>Item</title></pasted_content id="m1">';

  matcher.track({
    messageId: queuedMsgId, agentId: AGENT_ID, text: queuedPlainText, stagedImagePaths: [],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_000,
  });

  const { state, matchedDeliveries } = runClaudeLines({
    matcher,
    records: buildAbsorbedMidTurnSequence(pastedPrompt),
  });

  expect(state.blocks.map((block) => block.kind)).toEqual([
    "owner_message", "tool_call", "owner_message", "assistant_reply",
  ]);
  expect(state.blocks[0]).toMatchObject({ kind: "owner_message", text: "Initial task request" });
  expect(state.blocks[1]).toMatchObject({ kind: "tool_call", toolCallId: "tu_1", status: "succeeded" });
  expect(state.blocks[2]).toMatchObject({
    kind: "owner_message", text: queuedPlainText, deliveryState: "read", outboundMessageId: queuedMsgId,
  });
  expect(state.blocks[3]).toMatchObject({ kind: "assistant_reply", text: "Done handling both requests." });
  expect(matchedDeliveries).toEqual([{ messageId: queuedMsgId, matchedBlockId: state.blocks[2]?.id }]);
});

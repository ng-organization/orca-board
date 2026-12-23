import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  OutboundMessageIdSchema,
  type OwnerMessageBlock,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createAgyConversationReader } from "../adapters/agy-reader.ts";
import { createClaudeConversationReader } from "../adapters/claude-reader.ts";
import type { ProviderConversationReader } from "../adapters/conversation-types.ts";
import { DeliveryMatcher } from "./delivery-matcher.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-1158");

function parseOwnerAppend(
  reader: ProviderConversationReader,
  record: Readonly<Record<string, unknown>>,
  byteOffset: number,
): { readonly block: OwnerMessageBlock; readonly rawOwnerText: string } {
  const eff = reader.parseLine(JSON.stringify(record), {
    sessionId: SESSION_ID,
    byteOffset,
    filePath: "/tmp/s.jsonl",
    fullFilePath: null,
    registerOutput: () => {
      throw new Error("unexpected registerOutput");
    },
  })[0];
  if (eff?.kind !== "append" || eff.block.kind !== "owner_message") {
    throw new Error("expected owner_message append effect");
  }
  return { block: eff.block, rawOwnerText: eff.rawOwnerText ?? "" };
}

function createTwoImageMatcher(id1: string, id2: string): DeliveryMatcher {
  const matcher = new DeliveryMatcher("/home/dev");
  matcher.track({
    messageId: OutboundMessageIdSchema.parse(id1),
    agentId: AGENT_ID,
    text: "请看这张截图",
    stagedImagePaths: ["/tmp/staged/shot-1.png"],
    preSendSessionId: SESSION_ID,
    preSendByteOffset: 0,
    createdAtMs: 1_000,
  });
  matcher.track({
    messageId: OutboundMessageIdSchema.parse(id2),
    agentId: AGENT_ID,
    text: "两张图对比一下",
    stagedImagePaths: ["/tmp/staged/shot-2.png", "/tmp/staged/shot-3.png"],
    preSendSessionId: SESSION_ID,
    preSendByteOffset: 0,
    createdAtMs: 2_000,
  });
  return matcher;
}

it("matches Claude Code 1-image and 2-image owner records with session-incremented [Image #N] prefixes", () => {
  const matcher = createTwoImageMatcher("msg:claude000001", "msg:claude000002");
  const claude = createClaudeConversationReader();
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };

  const one = parseOwnerAppend(claude, {
    type: "user", timestamp: "2026-12-21T08:00:00.000Z", isSidechain: false,
    message: { role: "user", content: [{ type: "text", text: "[Image #1] 请看这张截图" }, img] },
  }, 100);
  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 100,
    rawOwnerText: one.rawOwnerText, observedImageCount: one.block.imageCount, nowMs: 1_500,
  })).toBe("msg:claude000001");

  const two = parseOwnerAppend(claude, {
    type: "user", timestamp: "2026-12-21T08:01:00.000Z", isSidechain: false,
    message: { role: "user", content: [{ type: "text", text: "[Image #2] [Image #3] 两张图对比一下" }, img, img] },
  }, 200);
  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 200,
    rawOwnerText: two.rawOwnerText, observedImageCount: two.block.imageCount, nowMs: 2_500,
  })).toBe("msg:claude000002");
});

it("matches agy 1-image and 2-image USER_INPUT records where images live in media and metadata", () => {
  const matcher = createTwoImageMatcher("msg:agy000000001", "msg:agy000000002");
  const agy = createAgyConversationReader();

  const one = parseOwnerAppend(agy, {
    step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE",
    content: "<USER_REQUEST>\n请看这张截图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- /tmp/agy/u0\n</ADDITIONAL_METADATA>",
    media: [{ mime_type: "image/png", uri: "/tmp/agy/u0" }],
  }, 100);
  expect(one.block.imageCount).toBe(1);
  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 100,
    rawOwnerText: one.rawOwnerText, observedImageCount: one.block.imageCount, nowMs: 1_500,
  })).toBe("msg:agy000000001");

  const two = parseOwnerAppend(agy, {
    step_index: 4, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE",
    content: "<USER_REQUEST>\n两张图对比一下\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- /tmp/agy/u1\n- /tmp/agy/u2\n</ADDITIONAL_METADATA>",
    media: [{ mime_type: "image/png", uri: "/tmp/agy/u1" }, { mime_type: "image/png", uri: "/tmp/agy/u2" }],
  }, 200);
  expect(two.block.imageCount).toBe(2);
  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 200,
    rawOwnerText: two.rawOwnerText, observedImageCount: two.block.imageCount, nowMs: 2_500,
  })).toBe("msg:agy000000002");
});

it("ignores uploaded-images text inside agy <USER_REQUEST> and non-image media items", () => {
  const agy = createAgyConversationReader();
  const pastedBody = "排查日志：The user has uploaded 2 image(s): - /tmp/fake.png";
  const plain = parseOwnerAppend(agy, {
    step_index: 5, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE",
    content: `<USER_REQUEST>\n${pastedBody}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>`,
    media: [{ mime_type: "application/pdf", uri: "/tmp/a.pdf" }, { mimeType: "audio/wav" }, null, "raw"],
  }, 300);
  expect(plain.block.imageCount).toBe(0);

  const camelImage = parseOwnerAppend(agy, {
    step_index: 6, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE",
    content: "<USER_REQUEST>\n单图加附件\n</USER_REQUEST>",
    media: [{ mimeType: "IMAGE/WEBP", uri: "/tmp/a.webp" }, { mime_type: "application/pdf", uri: "/tmp/b.pdf" }],
  }, 400);
  expect(camelImage.block.imageCount).toBe(1);

  const matcher = new DeliveryMatcher("/home/dev");
  matcher.track({
    messageId: OutboundMessageIdSchema.parse("msg:agyimg000001"),
    agentId: AGENT_ID, text: pastedBody, stagedImagePaths: ["/tmp/s1.png", "/tmp/s2.png"],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_000,
  });
  matcher.track({
    messageId: OutboundMessageIdSchema.parse("msg:agytxt000002"),
    agentId: AGENT_ID, text: pastedBody, stagedImagePaths: [],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_100,
  });
  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 300,
    rawOwnerText: plain.rawOwnerText, observedImageCount: plain.block.imageCount, nowMs: 1_500,
  })).toBe("msg:agytxt000002");
});

it("does not cross-claim same-text 1-image and 2-image pending messages when 2-image record arrives first", () => {
  const matcher = new DeliveryMatcher("/home/dev");
  matcher.track({
    messageId: OutboundMessageIdSchema.parse("msg:same1img0001"),
    agentId: AGENT_ID, text: "相同说明文字", stagedImagePaths: ["/tmp/staged/one.png"],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_000,
  });
  matcher.track({
    messageId: OutboundMessageIdSchema.parse("msg:same2img0002"),
    agentId: AGENT_ID, text: "相同说明文字", stagedImagePaths: ["/tmp/staged/two-a.png", "/tmp/staged/two-b.png"],
    preSendSessionId: SESSION_ID, preSendByteOffset: 0, createdAtMs: 1_100,
  });

  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 100,
    rawOwnerText: "[Image #2] [Image #3] 相同说明文字", observedImageCount: 2, nowMs: 1_500,
  })).toBe("msg:same2img0002");
  expect(matcher.matchOwnerText({
    agentId: AGENT_ID, sessionId: SESSION_ID, lineStartOffset: 200,
    rawOwnerText: "[Image #1] 相同说明文字", observedImageCount: 1, nowMs: 1_600,
  })).toBe("msg:same1img0001");
});

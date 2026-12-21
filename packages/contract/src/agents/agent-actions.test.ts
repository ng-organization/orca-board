import { describe, expect, it } from "vitest";
import {
  AGENT_STATUSES,
  AGENT_STATUS_NOT_SENDABLE_ERROR,
  ALL_AI_HINT_CODES,
  ALL_AI_HINT_I18N_KEYS,
  ALL_ERROR_CODES,
  ALL_ERROR_MESSAGE_I18N_KEYS,
  ALLOWED_IMAGE_MIME_TYPES,
  AllApiErrorSchema,
  CONVERSATION_OUTPUT_NOT_FOUND_ERROR,
  CONVERSATION_SESSION_NOT_FOUND_ERROR,
  ERROR_EXIT_CATEGORIES,
  ERROR_EXIT_CATEGORY_VALUES,
  IMAGE_ATTACHMENT_NOT_FOUND_ERROR,
  IMAGE_TOO_LARGE_ERROR,
  INVALID_CURSOR_ERROR,
  InterruptAgentInputSchema,
  InterruptAgentOutputSchema,
  MACHINE_UNREACHABLE_ERROR,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_UPLOAD_BYTES,
  NON_SENDABLE_AGENT_STATUSES,
  SENDABLE_AGENT_STATUSES,
  SEND_MESSAGE_STATUS_POLICY,
  SendAgentMessageInputSchema,
  SendAgentMessageOutputSchema,
  TERMINAL_NOT_FOUND_ERROR,
  TERMINAL_NOT_READY_ERROR,
  UNSUPPORTED_IMAGE_TYPE_ERROR,
  UploadAgentImageInputSchema,
  UploadAgentImageOutputSchema,
  isAgentStatusSendable,
} from "../index.ts";

const TS = "2026-12-07T08:15:00Z";
const IMG_1 = "img:0194b8c2a1f04e7b";
const IMG_2 = "img:0194b8c2a1f04e7c";
const MSG_1 = "msg:0194b8c2a1f04e7b";

function buildTooManyImageIds(): readonly string[] {
  const ids: string[] = [];
  for (let i = 0; i <= MAX_IMAGES_PER_MESSAGE; i += 1) {
    ids.push(`img:0194b8c2a1f04e${String(i).padStart(2, "0")}`);
  }
  return ids;
}

const VALID_SEND_INPUTS: readonly unknown[] = [
  { agentId: "m1:t1", expectedStatus: "working", text: "Please check line 12" },
  { agentId: "m1:t1", expectedStatus: "new_reply", text: "", imageIds: [IMG_1] },
  { agentId: "m1:t1", expectedStatus: "idle", text: "See screenshot", imageIds: [IMG_1, IMG_2] },
  { agentId: "m1:t1", expectedStatus: "idle", text: "Idempotent retry", messageId: MSG_1 },
];

const INVALID_SEND_INPUTS: readonly unknown[] = [
  { agentId: "m1:t1", expectedStatus: "waiting", text: "yes" },
  { agentId: "m1:t1", expectedStatus: "error", text: "retry" },
  { agentId: "m1:t1", expectedStatus: "unreported", text: "hi" },
  { agentId: "m1:t1", expectedStatus: "idle", text: "   " },
  { agentId: "m1:t1", expectedStatus: "idle", text: "", imageIds: [] },
  { agentId: "m1:t1", expectedStatus: "idle", text: "dup", imageIds: [IMG_1, IMG_1] },
  { agentId: "m1:t1", expectedStatus: "idle", text: "many", imageIds: buildTooManyImageIds() },
  { agentId: "m1:t1", expectedStatus: "idle", text: "hi", force: true },
  { agentId: "m1:t1", expectedStatus: "idle", text: "bad id", messageId: "not-a-msg-id" },
];

describe("sendable agent status policy (ADR 0015 & decisions #47/#51)", () => {
  it("partitions all AGENT_STATUSES cleanly into sendable and non-sendable sets", () => {
    expect(SENDABLE_AGENT_STATUSES).toEqual(["working", "new_reply", "idle"]);
    expect(NON_SENDABLE_AGENT_STATUSES).toEqual(["waiting", "error", "unreported"]);
    const combined = [...SENDABLE_AGENT_STATUSES, ...NON_SENDABLE_AGENT_STATUSES];
    expect(new Set(combined)).toEqual(new Set(AGENT_STATUSES));
    expect(combined).toHaveLength(AGENT_STATUSES.length);
    for (const status of SENDABLE_AGENT_STATUSES) {
      expect(isAgentStatusSendable(status)).toBe(true);
    }
    for (const status of NON_SENDABLE_AGENT_STATUSES) {
      expect(isAgentStatusSendable(status)).toBe(false);
    }
    expect(SEND_MESSAGE_STATUS_POLICY).toEqual({
      allowedStatuses: SENDABLE_AGENT_STATUSES,
      blockedStatuses: NON_SENDABLE_AGENT_STATUSES,
      requiresExpectedStatus: true,
      usesForceFlag: false,
      ownerOnly: true,
    });
  });
});

describe("image upload schema", () => {
  it("accepts PNG/JPEG/WebP/GIF up to 8 MiB and rejects empty, oversized, or disallowed MIME types", () => {
    expect(MAX_IMAGE_UPLOAD_BYTES).toBe(8 * 1024 * 1024);
    for (const mime of ALLOWED_IMAGE_MIME_TYPES) {
      const file = new File([new Uint8Array([1, 2, 3])], "shot.bin", { type: mime });
      expect(UploadAgentImageInputSchema.safeParse({ agentId: "m1:t1", file }).success).toBe(true);
    }
    expect(
      UploadAgentImageOutputSchema.safeParse({
        imageId: IMG_1, agentId: "m1:t1", mimeType: "image/png", sizeBytes: 1024, expiresAt: TS,
      }).success,
    ).toBe(true);

    const badFiles = [
      new File([], "empty.png", { type: "image/png" }),
      new File([new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)], "huge.png", { type: "image/png" }),
      new File(["<svg/>"], "x.svg", { type: "image/svg+xml" }),
      new File(["hello"], "note.txt", { type: "text/plain" }),
    ];
    for (const badFile of badFiles) {
      expect(UploadAgentImageInputSchema.safeParse({ agentId: "m1:t1", file: badFile }).success).toBe(false);
    }
  });
});

describe("sendMessage and interrupt schemas", () => {
  it("validates sendMessage text/images combinations, expectedStatus guard, and initial delivery states", () => {
    for (const input of VALID_SEND_INPUTS) {
      expect(SendAgentMessageInputSchema.safeParse(input).success).toBe(true);
    }
    for (const bad of INVALID_SEND_INPUTS) {
      expect(SendAgentMessageInputSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      SendAgentMessageOutputSchema.safeParse({
        messageId: MSG_1, agentId: "m1:t1", deliveryState: "delivered", sentAt: TS, imageCount: 1,
      }).success,
    ).toBe(true);
    expect(
      SendAgentMessageOutputSchema.safeParse({
        messageId: MSG_1, agentId: "m1:t1", deliveryState: "queued", sentAt: TS, imageCount: 0,
      }).success,
    ).toBe(true);
    expect(
      SendAgentMessageOutputSchema.safeParse({
        messageId: MSG_1, agentId: "m1:t1", deliveryState: "read", sentAt: TS, imageCount: 0,
      }).success,
    ).toBe(false);
  });

  it("enforces confirmed=true on interrupt and validates interrupt output", () => {
    expect(InterruptAgentInputSchema.safeParse({ agentId: "m1:t1", confirmed: true }).success).toBe(true);
    expect(InterruptAgentInputSchema.safeParse({ agentId: "m1:t1", confirmed: false }).success).toBe(false);
    expect(InterruptAgentInputSchema.safeParse({ agentId: "m1:t1" }).success).toBe(false);
    expect(
      InterruptAgentOutputSchema.safeParse({
        agentId: "m1:t1", outcome: "interrupted", status: "idle", interruptedAt: TS,
      }).success,
    ).toBe(true);
    expect(
      InterruptAgentOutputSchema.safeParse({
        agentId: "m1:t1", outcome: "killed", status: "error", interruptedAt: TS,
      }).success,
    ).toBe(false);
  });
});

it("validates deliveryTracking and deliveryTrackingReason consistency on sendMessage output", () => {
  expect(
    SendAgentMessageOutputSchema.safeParse({
      messageId: MSG_1, agentId: "m1:t1", deliveryState: "delivered", deliveryTracking: "tracked", sentAt: TS, imageCount: 1,
    }).success,
  ).toBe(true);
  expect(
    SendAgentMessageOutputSchema.safeParse({
      messageId: MSG_1, agentId: "m1:t1", deliveryState: "delivered",
      deliveryTracking: "unverified", deliveryTrackingReason: "session_locate_unavailable",
      sentAt: TS, imageCount: 0,
    }).success,
  ).toBe(true);
  expect(
    SendAgentMessageOutputSchema.safeParse({
      messageId: MSG_1, agentId: "m1:t1", deliveryState: "delivered",
      deliveryTracking: "unverified", sentAt: TS, imageCount: 0,
    }).success,
  ).toBe(false);
  expect(
    SendAgentMessageOutputSchema.safeParse({
      messageId: MSG_1, agentId: "m1:t1", deliveryState: "delivered",
      deliveryTracking: "tracked", deliveryTrackingReason: "session_locate_unavailable",
      sentAt: TS, imageCount: 0,
    }).success,
  ).toBe(false);
});

describe("Segment 3 error schemas, i18n keys, and exit categories", () => {
  it("validates all Segment 3 error payloads and complete code/hint registries", () => {
    expect(
      AGENT_STATUS_NOT_SENDABLE_ERROR.AGENT_STATUS_NOT_SENDABLE.data.safeParse({
        params: { agentId: "m1:t1", currentStatus: "waiting", expectedStatus: "working", waitingKind: "approval" },
        retryable: false, aiHint: "wait_for_sendable_status",
      }).success,
    ).toBe(true);
    expect(
      AGENT_STATUS_NOT_SENDABLE_ERROR.AGENT_STATUS_NOT_SENDABLE.data.safeParse({
        params: { agentId: "m1:t1", currentStatus: "waiting", expectedStatus: "working" },
        retryable: false, aiHint: "wait_for_sendable_status",
      }).success,
    ).toBe(false);
    expect(
      AGENT_STATUS_NOT_SENDABLE_ERROR.AGENT_STATUS_NOT_SENDABLE.data.safeParse({
        params: { agentId: "m1:t1", currentStatus: "error", expectedStatus: "working", waitingKind: "approval" },
        retryable: false, aiHint: "wait_for_sendable_status",
      }).success,
    ).toBe(false);
    expect(TERMINAL_NOT_READY_ERROR.TERMINAL_NOT_READY.data.safeParse({ params: { agentId: "m1:t1", retryAfterMs: 1000 }, retryable: true, aiHint: "retry_with_backoff" }).success).toBe(true);
    expect(MACHINE_UNREACHABLE_ERROR.MACHINE_UNREACHABLE.data.safeParse({ params: { machineCode: "m2" }, retryable: true, aiHint: "retry_with_backoff" }).success).toBe(true);
    expect(TERMINAL_NOT_FOUND_ERROR.TERMINAL_NOT_FOUND.data.safeParse({ params: { terminalId: "m1:t9" }, retryable: false, aiHint: "verify_terminal_id" }).success).toBe(true);
    expect(CONVERSATION_SESSION_NOT_FOUND_ERROR.CONVERSATION_SESSION_NOT_FOUND.data.safeParse({ params: { agentId: "m1:t1", sessionId: "s1" }, retryable: false, aiHint: "verify_session_id" }).success).toBe(true);
    expect(CONVERSATION_OUTPUT_NOT_FOUND_ERROR.CONVERSATION_OUTPUT_NOT_FOUND.data.safeParse({ params: { agentId: "m1:t1", outputId: "out-1" }, retryable: false, aiHint: "verify_output_id" }).success).toBe(true);
    expect(INVALID_CURSOR_ERROR.INVALID_CURSOR.data.safeParse({ params: { field: "beforeCursor" }, retryable: false, aiHint: "reset_cursor" }).success).toBe(true);
    expect(IMAGE_ATTACHMENT_NOT_FOUND_ERROR.IMAGE_ATTACHMENT_NOT_FOUND.data.safeParse({ params: { imageId: IMG_1 }, retryable: false, aiHint: "reupload_image" }).success).toBe(true);
    expect(IMAGE_TOO_LARGE_ERROR.IMAGE_TOO_LARGE.data.safeParse({ params: { maxBytes: MAX_IMAGE_UPLOAD_BYTES }, retryable: false, aiHint: "shrink_image" }).success).toBe(true);
    expect(UNSUPPORTED_IMAGE_TYPE_ERROR.UNSUPPORTED_IMAGE_TYPE.data.safeParse({ params: { mimeType: "image/svg+xml" }, retryable: false, aiHint: "convert_image_type" }).success).toBe(true);
    expect(AllApiErrorSchema.safeParse({ code: "TERMINAL_NOT_READY", params: { agentId: "m1:t1" }, retryable: true, aiHint: "retry_with_backoff" }).success).toBe(true);

    for (const code of ALL_ERROR_CODES) {
      expect(ALL_ERROR_MESSAGE_I18N_KEYS[code]).toBe(`errors.message.${code.toLowerCase()}`);
      expect(ERROR_EXIT_CATEGORY_VALUES).toContain(ERROR_EXIT_CATEGORIES[code]);
    }
    for (const hint of ALL_AI_HINT_CODES) {
      expect(ALL_AI_HINT_I18N_KEYS[hint]).toBe(`errors.hint.${hint}`);
    }
  });
});

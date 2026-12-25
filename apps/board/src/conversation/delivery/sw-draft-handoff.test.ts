import { AgentIdSchema, ImageAttachmentIdSchema, OutboundMessageIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  SwDraftReplyMessageSchema,
  createSwDraftHandoffVault,
  handleSwDraftMessage,
  isDraftHandoffSnapshotEmpty,
  type DraftHandoffSnapshot,
  type SwDraftHandoffVault,
} from "./sw-draft-handoff.ts";

const ORIGIN = "https://board.example";
const AGENT_A = AgentIdSchema.parse("m1:a1");
const IMG_1 = ImageAttachmentIdSchema.parse("img:0194b8c2a1f04e7b");
const MSG_1 = OutboundMessageIdSchema.parse("msg:0194b8c2a1f04e7b");

const EMPTY_SNAPSHOT: DraftHandoffSnapshot = { composers: {}, quotes: {}, asks: {} };
const COMPOSER_SNAPSHOT: DraftHandoffSnapshot = {
  composers: { [AGENT_A]: { text: "没发出去的草稿", readyImages: [], droppedImageCount: 0 } },
  quotes: {},
  asks: {},
};
const QUOTE_SNAPSHOT: DraftHandoffSnapshot = {
  composers: {},
  quotes: { [AGENT_A]: [{ text: "引用的句子", fromCode: false }] },
  asks: {},
};
const ASK_SNAPSHOT: DraftHandoffSnapshot = {
  composers: {},
  quotes: {},
  asks: { "q:001": { stepIndex: 0, drafts: { "0": { selectedLabels: ["好"], freeText: "补一句" } } } },
};
const OUTBOX_SNAPSHOT: DraftHandoffSnapshot = {
  composers: {},
  quotes: {},
  asks: {},
  outbox: {
    [AGENT_A]: [
      {
        messageId: MSG_1,
        expectedStatus: "idle",
        text: "等重试的话",
        imageIds: [IMG_1],
        status: "retrying",
        startedAtMs: 1_000,
      },
    ],
  },
};
const NON_EMPTY_SNAPSHOTS: readonly DraftHandoffSnapshot[] = [
  COMPOSER_SNAPSHOT,
  QUOTE_SNAPSHOT,
  ASK_SNAPSHOT,
  OUTBOX_SNAPSHOT,
];

function takeViaMessage(
  vault: SwDraftHandoffVault,
  source: unknown,
): { readonly handled: boolean; readonly replies: readonly unknown[] } {
  const replies: unknown[] = [];
  const handled = handleSwDraftMessage(vault, ORIGIN, {
    data: { type: "orca:take-unsent-drafts" },
    ports: [{ postMessage: (payload: unknown) => { replies.push(payload); } }],
    source,
  });
  return { handled, replies };
}

it("交接回执只清掉匹配的那一份，错编号不误清，走消息通道的回执同样生效", () => {
  const vault = createSwDraftHandoffVault({ now: () => 1_000 });
  vault.store(COMPOSER_SNAPSHOT);
  const first = vault.peek();
  expect(first.handoffId).not.toBeNull();
  expect(first.snapshot).toEqual(COMPOSER_SNAPSHOT);

  vault.ack(`${first.handoffId ?? ""}-wrong`);
  expect(vault.peek()).toEqual(first);

  expect(
    handleSwDraftMessage(vault, ORIGIN, {
      data: { type: "orca:ack-unsent-drafts", handoffId: `${first.handoffId ?? ""}-other` },
      source: { url: `${ORIGIN}/` },
    }),
  ).toBe(true);
  expect(vault.peek()).toEqual(first);

  vault.store(QUOTE_SNAPSHOT);
  const second = vault.peek();
  expect(second.handoffId).not.toBe(first.handoffId);

  expect(
    handleSwDraftMessage(vault, ORIGIN, {
      data: { type: "orca:ack-unsent-drafts", handoffId: first.handoffId },
      source: { url: `${ORIGIN}/` },
    }),
  ).toBe(true);
  expect(vault.peek()).toEqual(second);

  expect(
    handleSwDraftMessage(vault, ORIGIN, {
      data: { type: "orca:ack-unsent-drafts", handoffId: second.handoffId },
      source: { url: `${ORIGIN}/` },
    }),
  ).toBe(true);
  expect(vault.peek()).toEqual({ handoffId: null, snapshot: null });
});

it("别的来源或非法地址发来的消息一律拒收，不改暂存也不回包", () => {
  const vault = createSwDraftHandoffVault({ now: () => 2_000 });
  vault.store(COMPOSER_SNAPSHOT);
  const before = vault.peek();

  const badSources: readonly unknown[] = [
    { url: "https://evil.example/" },
    { url: "http://board.example/" },
    { url: "https://board.example:8443/" },
    { url: "://not-a-valid-url" },
  ];
  for (const source of badSources) {
    const sourceReplies: unknown[] = [];
    const badSource = { ...(typeof source === "object" && source !== null ? source : {}), postMessage: (msg: unknown) => { sourceReplies.push(msg); } };
    expect(
      handleSwDraftMessage(vault, ORIGIN, {
        data: { type: "orca:handoff-unsent-drafts", snapshot: QUOTE_SNAPSHOT },
        source: badSource,
      }),
    ).toBe(true);
    expect(
      handleSwDraftMessage(vault, ORIGIN, {
        data: { type: "orca:ack-unsent-drafts", handoffId: before.handoffId },
        source: badSource,
      }),
    ).toBe(true);
    expect(
      handleSwDraftMessage(vault, ORIGIN, {
        data: { type: "orca:clear-unsent-drafts" },
        source: badSource,
      }),
    ).toBe(true);
    const taken = takeViaMessage(vault, badSource);
    expect(taken.handled).toBe(true);
    expect(taken.replies).toHaveLength(0);
    expect(sourceReplies).toHaveLength(0);
    expect(vault.peek()).toEqual(before);
  }

  expect(handleSwDraftMessage(vault, ORIGIN, { data: { type: "unrelated" }, source: { url: `${ORIGIN}/` } })).toBe(false);
  expect(takeViaMessage(vault, null).replies).toHaveLength(1);
  expect(takeViaMessage(vault, { url: "" }).replies).toHaveLength(1);
});

it("写入空快照会把旧的清掉，空队列数组也算空", () => {
  const vault = createSwDraftHandoffVault({ now: () => 3_000 });
  const emptyVariants: readonly DraftHandoffSnapshot[] = [
    EMPTY_SNAPSHOT,
    { composers: {}, quotes: {}, asks: {}, outbox: {} },
    { composers: {}, quotes: {}, asks: {}, outbox: { [AGENT_A]: [] } },
  ];
  for (const emptySnap of emptyVariants) {
    expect(isDraftHandoffSnapshotEmpty(emptySnap)).toBe(true);
    vault.store(COMPOSER_SNAPSHOT);
    expect(vault.peek().snapshot).toEqual(COMPOSER_SNAPSHOT);
    vault.store(emptySnap);
    expect(vault.peek()).toEqual({ handoffId: null, snapshot: null });
  }
  expect(isDraftHandoffSnapshotEmpty(OUTBOX_SNAPSHOT)).toBe(false);
});

it("回复格式不对时 schema 拒收", () => {
  expect(
    SwDraftReplyMessageSchema.safeParse({
      type: "orca:unsent-drafts-reply",
      handoffId: "handoff-1",
      snapshot: OUTBOX_SNAPSHOT,
    }).success,
  ).toBe(true);
  expect(
    SwDraftReplyMessageSchema.safeParse({
      type: "orca:unsent-drafts-reply",
      handoffId: null,
      snapshot: null,
    }).success,
  ).toBe(true);

  const invalidReplies: readonly unknown[] = [
    { type: "orca:other-reply", handoffId: null, snapshot: null },
    { type: "orca:unsent-drafts-reply", handoffId: "", snapshot: null },
    { type: "orca:unsent-drafts-reply", handoffId: "handoff-1", snapshot: {} },
    { type: "orca:unsent-drafts-reply", handoffId: "handoff-1", snapshot: { composers: {}, quotes: {}, asks: {}, outbox: { [AGENT_A]: [{ status: "bad" }] } } },
    { type: "orca:unsent-drafts-reply", handoffId: "handoff-1", snapshot: { composers: { [AGENT_A]: { text: "x", readyImages: [], droppedImageCount: -1 } }, quotes: {}, asks: {} } },
  ];
  for (const bad of invalidReplies) {
    expect(SwDraftReplyMessageSchema.safeParse(bad).success).toBe(false);
  }
});

it("不变量：任何非空快照存进去都能原样取出，错回执不清，对回执和空快照必清", () => {
  const vault = createSwDraftHandoffVault({ now: () => 4_000 });
  for (const snapshot of NON_EMPTY_SNAPSHOTS) {
    vault.store(snapshot);
    const entry = vault.peek();
    expect(entry.handoffId).not.toBeNull();
    expect(entry.snapshot).toEqual(snapshot);

    vault.ack("not-the-id");
    expect(vault.peek()).toEqual(entry);

    vault.ack(entry.handoffId ?? "");
    expect(vault.peek()).toEqual({ handoffId: null, snapshot: null });

    vault.store(snapshot);
    vault.store(EMPTY_SNAPSHOT);
    expect(vault.peek()).toEqual({ handoffId: null, snapshot: null });
  }
});

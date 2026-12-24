import { ImageAttachmentIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { resolveOutboundSendTicket, type OutboundDraftPayload } from "./pending-send-dedupe.ts";

const IMAGE_A = ImageAttachmentIdSchema.parse("img:0194b8c2a1f04e7b");
const IMAGE_B = ImageAttachmentIdSchema.parse("img:0194b8c2a1f04e7c");
const QUOTE = { text: "只引用这一句。", fromCode: false };
const BASE: OutboundDraftPayload = { text: "同一句话", quotes: [QUOTE], imageIds: [IMAGE_A] };

it("内容一字没改沿用旧编号", () => {
  const first = resolveOutboundSendTicket(null, BASE);
  expect(resolveOutboundSendTicket(first, BASE).messageId).toBe(first.messageId);
});

it("只改引用或只改图片也换新编号，免得改过的内容被后台当重复丢掉", () => {
  const first = resolveOutboundSendTicket(null, BASE);
  const changed: readonly OutboundDraftPayload[] = [
    { ...BASE, quotes: [] },
    { ...BASE, quotes: [{ ...QUOTE, text: "换了一句。" }] },
    { ...BASE, quotes: [{ ...QUOTE, fromCode: true }] },
    { ...BASE, imageIds: [] },
    { ...BASE, imageIds: [IMAGE_B] },
  ];
  for (const draft of changed) {
    expect(resolveOutboundSendTicket(first, draft).messageId).not.toBe(first.messageId);
  }
});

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

it("引用或图片从没有变成有、或追加一条，也换新编号", () => {
  const noQuotesOrImages: OutboundDraftPayload = { text: "同一句话", quotes: [], imageIds: [] };
  const baseTicket = resolveOutboundSendTicket(null, noQuotesOrImages);
  const expanded: readonly OutboundDraftPayload[] = [
    { ...noQuotesOrImages, quotes: [QUOTE] },
    { ...noQuotesOrImages, imageIds: [IMAGE_A] },
    { ...noQuotesOrImages, quotes: [QUOTE], imageIds: [IMAGE_A] },
  ];
  for (const draft of expanded) {
    expect(resolveOutboundSendTicket(baseTicket, draft).messageId).not.toBe(baseTicket.messageId);
  }

  const first = resolveOutboundSendTicket(null, BASE);
  expect(resolveOutboundSendTicket(first, { ...BASE, quotes: [QUOTE, { text: "多一句。", fromCode: false }] }).messageId).not.toBe(first.messageId);
  expect(resolveOutboundSendTicket(first, { ...BASE, imageIds: [IMAGE_A, IMAGE_B] }).messageId).not.toBe(first.messageId);
});

it("不变量：引用和图片长度只要不同，双向比对都换新编号", () => {
  const variants: readonly OutboundDraftPayload[] = [
    { text: "同文", quotes: [], imageIds: [] },
    { text: "同文", quotes: [QUOTE], imageIds: [] },
    { text: "同文", quotes: [], imageIds: [IMAGE_A] },
    { text: "同文", quotes: [QUOTE], imageIds: [IMAGE_A] },
    { text: "同文", quotes: [QUOTE, { text: "二句", fromCode: true }], imageIds: [IMAGE_A, IMAGE_B] },
  ];
  for (const left of variants) {
    const ticket = resolveOutboundSendTicket(null, left);
    for (const right of variants) {
      const next = resolveOutboundSendTicket(ticket, right);
      expect(next.messageId === ticket.messageId).toBe(left === right);
    }
  }
});

import type { ImageAttachmentId } from "@orca-board/contract";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { generateOutboundMessageId } from "./outbound-send-retry.ts";
import type { HandoffPendingSend } from "./sw-draft-handoff.ts";

export interface OutboundDraftPayload {
  readonly text: string;
  readonly quotes: readonly ComposerQuote[];
  readonly imageIds: readonly ImageAttachmentId[];
}

function sameQuotes(
  left: readonly ComposerQuote[],
  right: readonly ComposerQuote[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === undefined || b === undefined || a.text !== b.text || a.fromCode !== b.fromCode) {
      return false;
    }
  }
  return true;
}

function sameImageIds(
  left: readonly ImageAttachmentId[],
  right: readonly ImageAttachmentId[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function doesDraftMatchPendingSend(
  pending: HandoffPendingSend,
  draft: OutboundDraftPayload,
): boolean {
  return (
    pending.text === draft.text &&
    sameQuotes(pending.quotes, draft.quotes) &&
    sameImageIds(pending.imageIds, draft.imageIds)
  );
}

export function resolveOutboundSendTicket(
  existing: HandoffPendingSend | null,
  draft: OutboundDraftPayload,
  baselineOwnerBlockIds?: readonly string[],
  sameContentAhead = 0,
): HandoffPendingSend {
  const matched = existing !== null && doesDraftMatchPendingSend(existing, draft);
  const messageId = matched ? existing.messageId : generateOutboundMessageId();
  const sentAtMs = matched && existing.sentAtMs !== undefined ? existing.sentAtMs : Date.now();
  const nextBaseline =
    matched && existing.baselineOwnerBlockIds !== undefined
      ? existing.baselineOwnerBlockIds
      : baselineOwnerBlockIds;
  const ahead = Math.max(sameContentAhead, matched ? (existing.sameContentAhead ?? 0) : 0);
  return {
    messageId,
    text: draft.text,
    quotes: draft.quotes.map((q) => ({ text: q.text, fromCode: q.fromCode })),
    imageIds: [...draft.imageIds],
    sentAtMs,
    ...(nextBaseline !== undefined && nextBaseline.length > 0
      ? { baselineOwnerBlockIds: [...nextBaseline] }
      : {}),
    ...(ahead > 0 ? { sameContentAhead: ahead } : {}),
  };
}

import {
  AllErrorCodeSchema,
  ImageAttachmentIdSchema,
  OutboundMessageIdSchema,
  SendableAgentStatusSchema,
} from "@orca-board/contract";
import { z } from "zod";

const DRAFT_HANDOFF_TTL_MS = 120_000;

const HandoffReadyImageSchema = z.object({
  imageId: ImageAttachmentIdSchema,
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  previewDataUrl: z.string().nullable(),
});

export type HandoffReadyImage = z.infer<typeof HandoffReadyImageSchema>;

const HandoffQuoteSchema = z.object({
  text: z.string(),
  fromCode: z.boolean(),
});

const HandoffPendingSendSchema = z.object({
  messageId: OutboundMessageIdSchema,
  text: z.string(),
  quotes: z.array(HandoffQuoteSchema),
  imageIds: z.array(ImageAttachmentIdSchema),
  sentAtMs: z.number().nonnegative().optional(),
  baselineOwnerBlockIds: z.array(z.string()).optional(),
  sameContentAhead: z.number().int().nonnegative().optional(),
});

export type HandoffPendingSend = z.infer<typeof HandoffPendingSendSchema>;

const HandoffComposerEntrySchema = z.object({
  text: z.string(),
  readyImages: z.array(HandoffReadyImageSchema),
  droppedImageCount: z.number().int().nonnegative(),
  pendingSend: HandoffPendingSendSchema.optional(),
});

export type HandoffComposerEntry = z.infer<typeof HandoffComposerEntrySchema>;

const HandoffAskItemSchema = z.object({
  selectedLabels: z.array(z.string()),
  freeText: z.string(),
});

const HandoffAskCardSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  drafts: z.record(z.string(), HandoffAskItemSchema),
});

export type HandoffAskCard = z.infer<typeof HandoffAskCardSchema>;

const HandoffFailureCodeSchema = z.union([
  AllErrorCodeSchema,
  z.literal("NETWORK_ERROR"),
  z.literal("UNKNOWN_ERROR"),
  z.literal("RETRY_EXPIRED"),
]);

const HandoffOutboundEntrySchema = z.object({
  messageId: OutboundMessageIdSchema,
  expectedStatus: SendableAgentStatusSchema,
  text: z.string(),
  imageIds: z.array(ImageAttachmentIdSchema),
  status: z.enum(["retrying", "failed"]),
  failureCode: HandoffFailureCodeSchema.optional(),
  startedAtMs: z.number().nonnegative(),
  sentAtMs: z.number().nonnegative().optional(),
  baselineOwnerBlockIds: z.array(z.string()).optional(),
  sameContentAhead: z.number().int().nonnegative().optional(),
  instanceKey: z.string().min(1).max(128).optional(),
});

export type HandoffOutboundEntry = z.infer<typeof HandoffOutboundEntrySchema>;

const DraftHandoffSnapshotSchema = z.object({
  composers: z.record(z.string(), HandoffComposerEntrySchema),
  quotes: z.record(z.string(), z.array(HandoffQuoteSchema)),
  asks: z.record(z.string(), HandoffAskCardSchema),
  outbox: z.record(z.string(), z.array(HandoffOutboundEntrySchema)).optional(),
});

export type DraftHandoffSnapshot = z.infer<typeof DraftHandoffSnapshotSchema>;

const SwDraftClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("orca:handoff-unsent-drafts"),
    snapshot: DraftHandoffSnapshotSchema,
  }),
  z.object({
    type: z.literal("orca:take-unsent-drafts"),
  }),
  z.object({
    type: z.literal("orca:ack-unsent-drafts"),
    handoffId: z.string().min(1),
  }),
  z.object({
    type: z.literal("orca:clear-unsent-drafts"),
  }),
]);

export const SwDraftReplyMessageSchema = z.object({
  type: z.literal("orca:unsent-drafts-reply"),
  handoffId: z.string().min(1).nullable(),
  snapshot: DraftHandoffSnapshotSchema.nullable(),
});

export function isDraftHandoffSnapshotEmpty(snapshot: DraftHandoffSnapshot): boolean {
  const hasOutbox =
    snapshot.outbox !== undefined &&
    Object.values(snapshot.outbox).some((items) => items.length > 0);
  return (
    Object.keys(snapshot.composers).length === 0 &&
    Object.keys(snapshot.quotes).length === 0 &&
    Object.keys(snapshot.asks).length === 0 &&
    !hasOutbox
  );
}

interface StoredDraftHandoffEntry {
  readonly handoffId: string;
  readonly snapshot: DraftHandoffSnapshot;
  readonly savedAtMs: number;
}

export interface SwDraftHandoffVault {
  store(snapshot: DraftHandoffSnapshot): void;
  peek(): { readonly handoffId: string | null; readonly snapshot: DraftHandoffSnapshot | null };
  ack(handoffId: string): void;
  clear(): void;
}

/**
 * Ephemeral in-memory draft vault inside the Service Worker.
 * Never writes to localStorage, sessionStorage, IndexedDB, or Cache Storage.
 */
export function createSwDraftHandoffVault(options?: {
  readonly now?: () => number;
  readonly ttlMs?: number;
}): SwDraftHandoffVault {
  const now = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? DRAFT_HANDOFF_TTL_MS;
  let current: StoredDraftHandoffEntry | null = null;
  let seq = 0;

  return {
    store(snapshot) {
      if (isDraftHandoffSnapshotEmpty(snapshot)) {
        current = null;
        return;
      }
      seq += 1;
      const savedAtMs = now();
      current = {
        handoffId: `handoff-${savedAtMs.toString(36)}-${String(seq)}`,
        snapshot,
        savedAtMs,
      };
    },
    peek() {
      if (current === null) return { handoffId: null, snapshot: null };
      const ageMs = now() - current.savedAtMs;
      if (!Number.isFinite(ageMs) || ageMs > ttlMs) {
        current = null;
        return { handoffId: null, snapshot: null };
      }
      return { handoffId: current.handoffId, snapshot: current.snapshot };
    },
    ack(handoffId) {
      if (current !== null && current.handoffId === handoffId) {
        current = null;
      }
    },
    clear() {
      current = null;
    },
  };
}

export interface SwDraftMessageEventLike {
  readonly data?: unknown;
  readonly ports?: readonly unknown[];
  readonly source?: unknown;
}

function isObjectRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isAllowedClientSource(source: unknown, expectedOrigin: string): boolean {
  if (!isObjectRecord(source)) return true;
  const rawUrl: unknown = Reflect.get(source, "url");
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return true;
  try {
    return new URL(rawUrl).origin === new URL(expectedOrigin).origin;
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

function replyToDraftClient(event: SwDraftMessageEventLike, payload: unknown): void {
  const firstPort: unknown = event.ports !== undefined ? event.ports[0] : undefined;
  if (isObjectRecord(firstPort)) {
    const postPort: unknown = Reflect.get(firstPort, "postMessage");
    if (typeof postPort === "function") {
      Reflect.apply(postPort, firstPort, [payload]);
      return;
    }
  }
  const src = event.source;
  if (isObjectRecord(src)) {
    const postSrc: unknown = Reflect.get(src, "postMessage");
    if (typeof postSrc === "function") {
      Reflect.apply(postSrc, src, [payload]);
    }
  }
}

export function handleSwDraftMessage(
  vault: SwDraftHandoffVault,
  expectedOrigin: string,
  event: SwDraftMessageEventLike,
): boolean {
  const parsed = SwDraftClientMessageSchema.safeParse(event.data);
  if (!parsed.success) return false;
  if (!isAllowedClientSource(event.source, expectedOrigin)) return true;

  switch (parsed.data.type) {
    case "orca:handoff-unsent-drafts":
      vault.store(parsed.data.snapshot);
      return true;
    case "orca:take-unsent-drafts": {
      const current = vault.peek();
      replyToDraftClient(event, {
        type: "orca:unsent-drafts-reply",
        handoffId: current.handoffId,
        snapshot: current.snapshot,
      });
      return true;
    }
    case "orca:ack-unsent-drafts":
      vault.ack(parsed.data.handoffId);
      return true;
    case "orca:clear-unsent-drafts":
      vault.clear();
      return true;
  }
}

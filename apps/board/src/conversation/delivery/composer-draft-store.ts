import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { ObservableState } from "../../shared/store/observable-store.ts";
import type { ComposerImageItem } from "../composer/image-attachments.ts";
import type { HandoffComposerEntry, HandoffReadyImage } from "./sw-draft-handoff.ts";

export interface ComposerDraftState {
  readonly text: string;
  readonly images: readonly ComposerImageItem[];
  readonly droppedImageCount: number;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly submitting: boolean;
}

const EMPTY_COMPOSER_DRAFT: ComposerDraftState = {
  text: "",
  images: [],
  droppedImageCount: 0,
  errorCode: null,
  errorDetail: null,
  submitting: false,
};

export function withComposerError(
  draft: ComposerDraftState, code: BoardApiErrorCode | null, detail: InternalErrorDetail | null = null,
): ComposerDraftState {
  return { ...draft, errorCode: code, errorDetail: code === "INTERNAL_ERROR" ? detail : null };
}

function toHandoffComposerEntry(draft: ComposerDraftState): HandoffComposerEntry | null {
  const readyImages: HandoffReadyImage[] = [];
  let unuploadedCount = 0;
  for (const item of draft.images) {
    if (item.status === "ready" && item.imageId !== null) {
      readyImages.push({
        imageId: item.imageId,
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        previewDataUrl: item.previewDataUrl,
      });
    } else {
      unuploadedCount += 1;
    }
  }
  const droppedImageCount = draft.droppedImageCount + unuploadedCount;
  if (draft.text.length === 0 && readyImages.length === 0 && droppedImageCount === 0) {
    return null;
  }
  return { text: draft.text, readyImages, droppedImageCount };
}

function restoreReadyImageItem(localId: string, item: HandoffReadyImage): ComposerImageItem {
  return {
    localId,
    file: new File([], item.name, { type: item.mimeType }),
    name: item.name,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    previewDataUrl: item.previewDataUrl,
    status: "ready",
    imageId: item.imageId,
    errorCode: null,
  };
}

/**
 * Composer drafts keyed by agent. Lives above the conversation page, so switching agents
 * (which remounts the page) neither drops a draft nor orphans an upload or send in flight.
 * Memory only.
 */
export class ComposerDraftStore extends ObservableState<ReadonlyMap<string, ComposerDraftState>> {
  private readonly lifetimes = new Map<string, AbortController>();
  private readonly touchedTextKeys = new Set<string>();
  private readonly touchedImageKeys = new Set<string>();
  private mutationSeq = 0;
  private lastImageSeq = 0;

  constructor() {
    super(new Map());
  }

  /**
   * Aborted when this draft's agent leaves, on component unmount, or on sign-out. Async work captures
   * it when it starts and must not write back once aborted.
   */
  signalOf(key: string): AbortSignal {
    const existing = this.lifetimes.get(key);
    if (existing !== undefined) return existing.signal;
    const created = new AbortController();
    this.lifetimes.set(key, created);
    return created.signal;
  }

  read(key: string): ComposerDraftState {
    return this.snapshot.get(key) ?? EMPTY_COMPOSER_DRAFT;
  }

  update(key: string, change: (prev: ComposerDraftState) => ComposerDraftState): void {
    const prev = this.read(key);
    const next = change(prev);
    let mutated = false;
    if (next.text !== prev.text) {
      this.touchedTextKeys.add(key);
      mutated = true;
    }
    if (next.images !== prev.images || next.droppedImageCount !== prev.droppedImageCount) {
      this.touchedImageKeys.add(key);
      mutated = true;
    }
    if (mutated) this.mutationSeq += 1;
    this.setSnapshot(new Map(this.snapshot).set(key, next));
  }

  ownerMutationSeq(): number {
    return this.mutationSeq;
  }

  /** Never reused, so a late upload result cannot land on a newer image. */
  nextImageLocalId(): string {
    this.lastImageSeq += 1;
    return `img-${String(this.lastImageSeq)}`;
  }

  /** Drafts whose key is not counted (their agent left, so nobody can see or clear them) are skipped. */
  hasUnsent(isCounted: (key: string) => boolean): boolean {
    return [...this.snapshot].some(([key, draft]) => isCounted(key) && (draft.text.trim().length > 0 || draft.images.length > 0));
  }

  exportForHandoff(): Readonly<Record<string, HandoffComposerEntry>> {
    const out: Record<string, HandoffComposerEntry> = {};
    for (const [key, draft] of this.snapshot) {
      const entry = toHandoffComposerEntry(draft);
      if (entry !== null) out[key] = entry;
    }
    return out;
  }

  restoreFromHandoff(entries: Readonly<Record<string, HandoffComposerEntry>>): void {
    const nextMap = new Map(this.snapshot);
    let changed = false;
    for (const [key, entry] of Object.entries(entries)) {
      const prev = this.read(key);
      if (prev.submitting) continue;
      const canRestoreText = !this.touchedTextKeys.has(key) && prev.text.length === 0 && entry.text.length > 0;
      const canRestoreImages =
        !this.touchedImageKeys.has(key) &&
        prev.images.length === 0 &&
        prev.droppedImageCount === 0 &&
        (entry.readyImages.length > 0 || entry.droppedImageCount > 0);
      if (!canRestoreText && !canRestoreImages) continue;
      nextMap.set(key, {
        ...prev,
        text: canRestoreText ? entry.text : prev.text,
        images: canRestoreImages
          ? entry.readyImages.map((img) => restoreReadyImageItem(this.nextImageLocalId(), img))
          : prev.images,
        droppedImageCount: canRestoreImages ? entry.droppedImageCount : prev.droppedImageCount,
        submitting: false,
      });
      changed = true;
    }
    if (changed) this.setSnapshot(nextMap);
  }

  /** The text stays for the next agent in that terminal; the server already deleted the images. */
  agentLeft(key: string): void {
    this.lifetimes.get(key)?.abort();
    this.lifetimes.delete(key);
    const prev = this.snapshot.get(key);
    if (prev === undefined) return;
    this.setSnapshot(new Map(this.snapshot).set(key, { ...EMPTY_COMPOSER_DRAFT, text: prev.text }));
  }

  /** Aborts in-flight uploads and sends on component unmount without wiping draft state. */
  dispose(): void {
    for (const lifetime of this.lifetimes.values()) lifetime.abort();
    this.lifetimes.clear();
  }

  clearAll(): void {
    this.dispose();
    this.touchedTextKeys.clear();
    this.touchedImageKeys.clear();
    this.mutationSeq = 0;
    this.setSnapshot(new Map());
  }
}

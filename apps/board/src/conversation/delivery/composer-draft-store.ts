import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { ObservableState } from "../../shared/store/observable-store.ts";
import type { ComposerImageItem } from "../composer/image-attachments.ts";

export interface ComposerDraftState {
  readonly text: string;
  readonly images: readonly ComposerImageItem[];
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly submitting: boolean;
}

const EMPTY_COMPOSER_DRAFT: ComposerDraftState = {
  text: "", images: [], errorCode: null, errorDetail: null, submitting: false,
};

export function withComposerError(
  draft: ComposerDraftState, code: BoardApiErrorCode | null, detail: InternalErrorDetail | null = null,
): ComposerDraftState {
  return { ...draft, errorCode: code, errorDetail: code === "INTERNAL_ERROR" ? detail : null };
}

/**
 * Composer drafts keyed by agent. Lives above the conversation page, so switching agents
 * (which remounts the page) neither drops a draft nor orphans an upload or send in flight.
 * Memory only.
 */
export class ComposerDraftStore extends ObservableState<ReadonlyMap<string, ComposerDraftState>> {
  private readonly lifetimes = new Map<string, AbortController>();
  private lastImageSeq = 0;

  constructor() {
    super(new Map());
  }

  /**
   * Aborted when this draft's agent leaves, or on sign-out. Async work captures it when it starts
   * and must not write back once aborted.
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
    this.setSnapshot(new Map(this.snapshot).set(key, change(this.read(key))));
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

  /** The text stays for the next agent in that terminal; the server already deleted the images. */
  agentLeft(key: string): void {
    this.lifetimes.get(key)?.abort();
    this.lifetimes.delete(key);
    if (this.snapshot.has(key)) this.update(key, ({ text }) => ({ ...EMPTY_COMPOSER_DRAFT, text }));
  }

  clearAll(): void {
    for (const lifetime of this.lifetimes.values()) lifetime.abort();
    this.lifetimes.clear();
    this.setSnapshot(new Map());
  }
}

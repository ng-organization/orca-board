import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { ObservableState } from "../../shared/store/observable-store.ts";
import type { ComposerImageItem } from "./image-attachments.ts";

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
  private signedIn = new AbortController();
  private lastImageSeq = 0;

  constructor() {
    super(new Map());
  }

  /** Aborted on sign-out. Async work captures it when it starts and must not write back once aborted. */
  get signal(): AbortSignal {
    return this.signedIn.signal;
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

  hasUnsent(): boolean {
    return [...this.snapshot.values()].some((draft) => draft.text.trim().length > 0 || draft.images.length > 0);
  }

  clearAll(): void {
    this.signedIn.abort();
    this.signedIn = new AbortController();
    this.setSnapshot(new Map());
  }
}

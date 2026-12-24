import { ObservableState } from "../../shared/store/observable-store.ts";
import {
  appendComposerQuote, removeComposerQuoteAt, removeSentComposerQuotes, updateQuoteListForKey,
  type ComposerQuote,
} from "../composer/composer-quote-format.ts";

export const EMPTY_QUOTES: readonly ComposerQuote[] = [];

/** Per-agent unsent quote strips. Memory only. */
export class QuoteDraftStore extends ObservableState<ReadonlyMap<string, readonly ComposerQuote[]>> {
  private readonly touchedKeys = new Set<string>();
  private mutationSeq = 0;

  constructor() { super(new Map()); }

  hasQuotes(agentId: string): boolean {
    return (this.snapshot.get(agentId)?.length ?? 0) > 0;
  }

  add(agentId: string, quote: ComposerQuote): void {
    this.touchedKeys.add(agentId);
    this.mutationSeq += 1;
    this.setSnapshot(updateQuoteListForKey(this.snapshot, agentId, (list) => appendComposerQuote(list, quote)));
  }

  removeAt(agentId: string, index: number): void {
    this.touchedKeys.add(agentId);
    this.mutationSeq += 1;
    this.setSnapshot(updateQuoteListForKey(this.snapshot, agentId, (list) => removeComposerQuoteAt(list, index)));
  }

  markSent(agentId: string, sentQuotes: readonly ComposerQuote[]): void {
    this.touchedKeys.add(agentId);
    this.mutationSeq += 1;
    this.setSnapshot(updateQuoteListForKey(this.snapshot, agentId, (list) => removeSentComposerQuotes(list, sentQuotes)));
  }

  ownerMutationSeq(): number { return this.mutationSeq; }

  exportForHandoff(): Record<string, ComposerQuote[]> {
    const out: Record<string, ComposerQuote[]> = {};
    for (const [key, quotes] of this.snapshot) {
      if (quotes.length > 0) out[key] = quotes.map((q) => ({ text: q.text, fromCode: q.fromCode }));
    }
    return out;
  }

  restoreFromHandoff(entries: Readonly<Record<string, readonly ComposerQuote[]>>): void {
    const nextMap = new Map(this.snapshot);
    let changed = false;
    for (const [key, list] of Object.entries(entries)) {
      if (this.touchedKeys.has(key) || this.snapshot.has(key) || list.length === 0) continue;
      nextMap.set(key, list.map((q) => ({ text: q.text, fromCode: q.fromCode })));
      changed = true;
    }
    if (changed) this.setSnapshot(nextMap);
  }

  clearAll(): void {
    this.touchedKeys.clear();
    this.mutationSeq = 0;
    if (this.snapshot.size > 0) this.setSnapshot(new Map());
  }
}

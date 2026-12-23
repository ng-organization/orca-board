import { useEffect, useState } from "react";
import type { BoardStore } from "../../agents/state/board-store.ts";
import { AskDraftStore } from "../../questions/ask-draft-store.ts";
import type { QuestionStore } from "../../questions/question-store.ts";
import { OutboundSendStore } from "../delivery/outbound-send-store.ts";
import { ComposerDraftStore } from "./composer-draft-store.ts";

/** Everything typed but not delivered yet, for every agent; lives as long as the sign-in. */
export interface UnsentDrafts {
  readonly composer: ComposerDraftStore;
  readonly ask: AskDraftStore;
  readonly outbound: OutboundSendStore;
  readonly hasUnsent: () => boolean;
  readonly clearAll: () => void;
}

function createUnsentDrafts(boardStore: BoardStore): UnsentDrafts {
  const composer = new ComposerDraftStore();
  const ask = new AskDraftStore();
  const outbound = new OutboundSendStore((agentId) =>
    boardStore.getSnapshot().projects.flatMap((project) => project.agents).find((agent) => agent.id === agentId) ?? null);
  const stores = [composer, ask, outbound];
  return {
    composer, ask, outbound,
    hasUnsent: () => stores.some((store) => store.hasUnsent()),
    clearAll: () => { for (const store of stores) store.clearAll(); },
  };
}

export function useUnsentDrafts(session: { readonly boardStore: BoardStore; readonly questionStore: QuestionStore }): UnsentDrafts {
  const { boardStore, questionStore } = session;
  const [drafts] = useState<UnsentDrafts>(() => createUnsentDrafts(boardStore));
  useEffect(
    () => questionStore.subscribe(() => { drafts.ask.keepOnlyPending(questionStore.getSnapshot().questions); }),
    [drafts, questionStore],
  );
  useEffect(() => () => { drafts.clearAll(); }, [drafts]);
  return drafts;
}

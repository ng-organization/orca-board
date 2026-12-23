import type { AgentId } from "@orca-board/contract";
import { useEffect, useState } from "react";
import type { BoardStore, BoardStoreSnapshot } from "../../agents/state/board-store.ts";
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

function listAgents(snapshot: BoardStoreSnapshot) {
  return snapshot.projects.flatMap((project) => project.agents);
}

function createUnsentDrafts(boardStore: BoardStore): UnsentDrafts {
  const composer = new ComposerDraftStore();
  const ask = new AskDraftStore();
  const outbound = new OutboundSendStore((agentId) =>
    listAgents(boardStore.getSnapshot()).find((agent) => agent.id === agentId) ?? null);
  return {
    composer, ask, outbound,
    hasUnsent: () => {
      const board = boardStore.getSnapshot();
      const listed = new Set<string>(listAgents(board).map((agent) => agent.id));
      return composer.hasUnsent((agentId) => !board.hasSnapshot || listed.has(agentId)) || ask.hasUnsent() || outbound.hasUnsent();
    },
    clearAll: () => { composer.clearAll(); ask.clearAll(); outbound.clearAll(); },
  };
}

/**
 * An agent has left once a loaded board no longer lists it. An unreachable machine keeps its agents
 * listed, so a dropped connection touches nothing here.
 */
function watchAgentsLeaving(boardStore: BoardStore, drafts: UnsentDrafts): () => void {
  let projects: BoardStoreSnapshot["projects"] | null = null;
  let listed: ReadonlySet<AgentId> = new Set();
  const sync = (): void => {
    const board = boardStore.getSnapshot();
    if (!board.hasSnapshot || board.projects === projects) return;
    projects = board.projects;
    const previous = listed;
    listed = new Set(listAgents(board).map((agent) => agent.id));
    for (const agentId of previous) {
      if (listed.has(agentId)) continue;
      drafts.composer.agentLeft(agentId);
      drafts.outbound.agentLeft(agentId);
    }
    for (const agentId of listed) {
      if (!previous.has(agentId)) drafts.outbound.agentAppeared(agentId);
    }
  };
  sync();
  return boardStore.subscribe(sync);
}

export function useUnsentDrafts(session: { readonly boardStore: BoardStore; readonly questionStore: QuestionStore }): UnsentDrafts {
  const { boardStore, questionStore } = session;
  const [drafts] = useState<UnsentDrafts>(() => createUnsentDrafts(boardStore));
  useEffect(() => watchAgentsLeaving(boardStore, drafts), [boardStore, drafts]);
  useEffect(
    () => questionStore.subscribe(() => { drafts.ask.keepOnlyPending(questionStore.getSnapshot().questions); }),
    [drafts, questionStore],
  );
  useEffect(() => () => { drafts.clearAll(); }, [drafts]);
  return drafts;
}

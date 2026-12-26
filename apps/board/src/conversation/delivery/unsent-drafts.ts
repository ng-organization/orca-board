import type { AgentId } from "@orca-board/contract";
import { useEffect, useState } from "react";
import type { BoardStore, BoardStoreSnapshot } from "../../agents/state/board-store.ts";
import { AskDraftStore } from "../../questions/ask-user-draft.ts";
import type { QuestionStore } from "../../questions/question-store.ts";
import { ComposerDraftStore } from "./composer-draft-store.ts";
import { OutboundSendStore } from "./outbound-send-store.ts";

/** Everything typed but not delivered yet, for every agent; lives as long as the sign-in. */
export interface UnsentDrafts {
  readonly composer: ComposerDraftStore;
  readonly ask: AskDraftStore;
  readonly outbound: OutboundSendStore;
  readonly hasUnsent: () => boolean;
  readonly clearAll: () => void;
}

const unsentDraftChangeListeners = new Set<() => void>();

export function notifyUnsentDraftChange(): void {
  for (const listener of [...unsentDraftChangeListeners]) {
    listener();
  }
}

export function subscribeUnsentDraftChanges(listener: () => void): () => void {
  unsentDraftChangeListeners.add(listener);
  return () => {
    unsentDraftChangeListeners.delete(listener);
  };
}

function listAgents(snapshot: BoardStoreSnapshot) {
  return snapshot.projects.flatMap((project) => project.agents);
}

function createUnsentDrafts(boardStore: BoardStore): UnsentDrafts {
  const composer = new ComposerDraftStore();
  const ask = new AskDraftStore();
  const outbound = new OutboundSendStore(
    (agentId) => listAgents(boardStore.getSnapshot()).find((agent) => agent.id === agentId) ?? null,
    (agentId) => {
      const board = boardStore.getSnapshot();
      return board.hasSnapshot && !listAgents(board).some((agent) => agent.id === agentId);
    },
    () => boardStore.getSnapshot().hasSnapshot,
  );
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
    const currentAgents = listAgents(board);
    listed = new Set(currentAgents.map((agent) => agent.id));
    for (const agentId of previous) {
      if (listed.has(agentId)) continue;
      drafts.composer.agentLeft(agentId);
      drafts.outbound.agentLeft(agentId);
    }
    drafts.outbound.keepOnlyAgents(listed);
    for (const agentId of listed) {
      if (!previous.has(agentId)) drafts.outbound.agentAppeared(agentId);
    }
    drafts.outbound.checkAgentInstances(currentAgents);
    drafts.outbound.resumePendingRetries();
  };
  sync();
  return boardStore.subscribe(sync);
}

export function useUnsentDrafts(session: { readonly boardStore: BoardStore; readonly questionStore: QuestionStore }): UnsentDrafts {
  const { boardStore, questionStore } = session;
  const [drafts] = useState<UnsentDrafts>(() => createUnsentDrafts(boardStore));
  useEffect(() => watchAgentsLeaving(boardStore, drafts), [boardStore, drafts]);
  useEffect(
    () =>
      questionStore.subscribe(() => {
        const snap = questionStore.getSnapshot();
        if (snap.hasLoaded === true) drafts.ask.keepOnlyPending(snap.questions);
      }),
    [drafts, questionStore],
  );
  useEffect(() => {
    const unsubs = [
      drafts.composer.subscribe(notifyUnsentDraftChange),
      drafts.ask.subscribe(notifyUnsentDraftChange),
      drafts.outbound.subscribe(notifyUnsentDraftChange),
      boardStore.subscribe(notifyUnsentDraftChange),
      questionStore.subscribe(notifyUnsentDraftChange),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [boardStore, drafts, questionStore]);
  useEffect(
    () => () => {
      drafts.composer.dispose();
      drafts.outbound.dispose();
    },
    [drafts],
  );
  return drafts;
}

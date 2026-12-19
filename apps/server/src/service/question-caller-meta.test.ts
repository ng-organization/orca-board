import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  TerminalIdSchema,
  buildRemoteProjectAliasTargets,
  deriveRemoteProjectId,
  resolveRemoteAliases,
  type ListAgentsOutput,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { normalizeQuestionCaller, resolveQuestionCallerMetadata } from "./question-caller-meta.ts";

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function createOfflineBoardService(
  remoteProjectAliases: ReadonlyMap<
    NonNullable<ReturnType<typeof deriveRemoteProjectId>>,
    { readonly id: NonNullable<ReturnType<typeof deriveRemoteProjectId>>; readonly name: string }
  >,
): BoardService {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: (): ListAgentsOutput => ({
      serverTime: "2026-12-07T06:00:00.000Z",
      latestSeq: 1,
      projects: [],
    }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => null,
    getTerminalRuntime: () => null,
    getRemoteProjectAliases: () => remoteProjectAliases,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: (terminalId) =>
      Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
    watchTerminalScreen: (terminalId) =>
      Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
}

function createOfflineAgentStore(oldProjectId: NonNullable<ReturnType<typeof deriveRemoteProjectId>>) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const agentId = AgentIdSchema.parse(`${LOCAL_MACHINE_CODE}:t1`);
  store.upsertAgentRecord({
    agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode: LOCAL_MACHINE_CODE,
    provider: "claude_code", crashedAt: null, crashExpiresAt: null,
    lastProjectId: oldProjectId, lastProjectKind: "remote_repo", lastProjectName: "legacy-repo",
    lastName: "offline-agent", updatedAt: "2026-12-07T06:00:00.000Z",
  });
  return { store, agentId };
}

it("remaps persisted old remote_repo projectId and name when an offline agent registers a question (#794)", () => {
  const aliasRes = resolveRemoteAliases({
    "https://github.com/org-old/legacy-repo.git": "https://github.com/org-new/canonical-repo.git",
  });
  expect(aliasRes.ok).toBe(true);
  if (!aliasRes.ok) return;
  const oldProjectId = deriveRemoteProjectId("https://github.com/org-old/legacy-repo");
  const newProjectId = deriveRemoteProjectId("https://github.com/org-new/canonical-repo");
  expect(oldProjectId).not.toBeNull();
  expect(newProjectId).not.toBeNull();
  if (oldProjectId === null || newProjectId === null) return;

  const { store, agentId } = createOfflineAgentStore(oldProjectId);
  const boardService = createOfflineBoardService(buildRemoteProjectAliasTargets(aliasRes.aliases));
  const caller = normalizeQuestionCaller({
    kind: "standalone_agent",
    machineCode: LOCAL_MACHINE_CODE,
    agentId,
  });
  const approval = { toolName: "Bash", summary: "run", command: "ls", inputPreview: null, suggestions: [] };

  expect(
    resolveQuestionCallerMetadata(caller, { source: "hook", kind: "approval", projectId: oldProjectId, approval }, boardService, store),
  ).toMatchObject({ ok: false, code: "FORBIDDEN" });
  expect(
    resolveQuestionCallerMetadata(caller, { source: "hook", kind: "approval", approval }, boardService, store),
  ).toMatchObject({ ok: true, projectId: newProjectId, projectName: "canonical-repo" });
  expect(
    resolveQuestionCallerMetadata(caller, { source: "hook", kind: "approval", projectId: newProjectId, approval }, boardService, store),
  ).toMatchObject({ ok: true, projectId: newProjectId, projectName: "canonical-repo" });

  store.close();
});

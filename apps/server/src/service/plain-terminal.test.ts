import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type Identity,
  type ProjectSummary,
  type Segment5BoardEvent,
  type TerminalId,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrClientHandlers, HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { resolveEffectiveProject } from "./board-project-grouping.ts";

const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

function makePlainHerdrClient(plainTerm: HerdrTerminal): {
  readonly client: HerdrClientPort;
  readonly emitFinished: () => Promise<void>;
} {
  let handlersRef: HerdrClientHandlers | null = null;
  const client: HerdrClientPort = {
    start: async (handlers: HerdrClientHandlers) => {
      handlersRef = handlers;
      await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [plainTerm], machines: [] });
    },
    listMachines: vi.fn().mockResolvedValue([]),
    listTerminals: vi.fn().mockResolvedValue({ terminals: [plainTerm], hidden_finished: 0, machines: [] }),
    readTerminalScreen: vi.fn().mockResolvedValue({ text: "vim buffer", complete: true, how: "screen", why: null }),
    putTerminalFile: vi.fn(),
    interruptTerminal: vi.fn(),
    execOnMachine: vi.fn(),
    isConnected: () => true,
    close: vi.fn().mockResolvedValue(undefined),
  };
  return {
    client,
    emitFinished: async () => {
      await handlersRef?.onEvent({ seq: 2, type: "finished", terminal: "t9", data: { reason: "exited" } });
    },
  };
}

it("lists plain terminals owner-only with scrubbed titles, removes on exit, and serves readTerminalScreen", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 24 });
  const plainTerm: HerdrTerminal = {
    address: "t9", name: "shell-1", parent: null, labels: {}, argv: ["zsh"], state: "live",
    cwd: "/home/dev/demo", created_ms: 1700000000000, title: "zsh /home/dev/demo",
    turn: 0, reported: false, status: null,
    foreground: { name: "/usr/bin/vim", pid: 500, argv: ["vim"], cwd: "/home/dev/demo" },
  };
  const { client, emitFinished } = makePlainHerdrClient(plainTerm);
  const board = createBoardService({
    herdrClient: client,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger: createNoopLogger(),
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    homeDir: "/home/dev",
  });
  await board.start();

  const ownerList = board.listAgents({ kind: "owner" });
  expect(ownerList.projects[0]?.terminals).toHaveLength(1);
  expect(ownerList.projects[0]?.terminals?.[0]).toMatchObject({ id: "m1:t9", title: "zsh ~/demo", command: "vim" });
  const roleIdentity: Identity = {
    kind: "role",
    role: "liaison",
    machineCode: LOCAL_MACHINE_CODE,
    projectId: PROJECT_ID,
    workGroupId: null,
    issueNumber: null,
  };
  expect(board.listAgents(roleIdentity).projects).toEqual([]);

  const screen = await board.readTerminalScreen(TerminalIdSchema.parse("m1:t9"), 20, { lane: "view" });
  expect(screen).toMatchObject({ ok: true, output: { content: "vim buffer", incomplete: false } });

  const events: Segment5BoardEvent[] = [];
  const ac = new AbortController();
  const collect = (async () => {
    for await (const ev of board.subscribeEvents(0, ac.signal)) {
      events.push(ev);
      if (ev.kind === "terminal_removed") break;
    }
  })();
  await emitFinished();
  await collect;
  expect(events.some((e) => e.kind === "terminal_removed" && e.terminalId === "m1:t9")).toBe(true);
  await board.stop();
  store.close();
});

it("resolves non-repo terminals along ancestor parent chains and falls back to other on missing/cyclic parents", () => {
  const repoA: ProjectSummary = { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "alpha" };
  const t1 = TerminalIdSchema.parse("m1:t1");
  const t2 = TerminalIdSchema.parse("m1:t2");
  const t3 = TerminalIdSchema.parse("m1:t3");
  const t4 = TerminalIdSchema.parse("m1:t4");
  const t5 = TerminalIdSchema.parse("m1:t5");
  const t99 = TerminalIdSchema.parse("m1:t99");
  const ownProjects = new Map<TerminalId, ProjectSummary>([
    [t1, repoA],
    [t2, OTHER_PROJECT_SUMMARY],
    [t3, OTHER_PROJECT_SUMMARY],
    [t4, OTHER_PROJECT_SUMMARY],
    [t5, OTHER_PROJECT_SUMMARY],
  ]);
  const parentTerminalIds = new Map<TerminalId, TerminalId | null>([
    [t1, null],
    [t2, t1],
    [t3, t2],
    [t4, t5],
    [t5, t4],
  ]);
  expect(resolveEffectiveProject({ terminalId: t3, ownProjects, parentTerminalIds })).toEqual(repoA);
  expect(resolveEffectiveProject({ terminalId: t4, ownProjects, parentTerminalIds })).toEqual(OTHER_PROJECT_SUMMARY);
  parentTerminalIds.set(t2, t99);
  expect(resolveEffectiveProject({ terminalId: t3, ownProjects, parentTerminalIds })).toEqual(OTHER_PROJECT_SUMMARY);
});

import { AgentIdSchema, type AgentProvider, type MachineCode } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type {
  GitRepoCommandTarget,
  ListGitRepoFilesResult,
  ResolveGitRepoRootResult,
} from "../adapters/git-repo-files-adapter.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { AGENT_FILES_CACHE_TTL_MS, createAgentFilesService } from "./agent-files-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";

function makeTerminal(cwd: string) {
  return {
    address: "t1",
    name: "agent",
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd,
    state: "live" as const,
    created_ms: 1000,
    title: "",
    turn: 1,
    reported: true,
    status: { state: "idle" as const, app: "claude-code" },
    foreground: { pid: 123, name: "claude", argv: ["claude"], cwd },
  };
}

function makeRuntime(overrides: {
  readonly agentId?: string;
  readonly provider?: AgentProvider;
  readonly machineCode?: MachineCode;
  readonly hcMachineName?: string | null;
  readonly machineConnected?: boolean;
  readonly cwd?: string;
  readonly noTerminal?: boolean;
}): AgentRuntimeTarget {
  const machineCode = overrides.machineCode ?? "m1";
  const agentId = AgentIdSchema.parse(overrides.agentId ?? `${machineCode}:t1`);
  const cwd = overrides.cwd ?? "/repos/alpha";
  const hasTerminal = overrides.noTerminal !== true;
  const projectId = `local:${machineCode}:0123456789abcdef`;
  return {
    summary: {
      id: agentId,
      terminalId: agentId,
      machineCode,
      machineLabel: null,
      projectId,
      name: "agent",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: overrides.provider ?? "claude_code",
      status: "idle",
      waitingKind: null,
      statusSince: "2026-12-11T00:00:00.000Z",
      activity: null,
      turnSeq: 1,
      ...(overrides.machineConnected === false ? { machineReachable: false } : {}),
    },
    project: { kind: "local", id: projectId, machineCode, name: "alpha" },
    terminal: hasTerminal ? makeTerminal(cwd) : null,
    hcAddress: "t1",
    machineInfo: {
      machineCode,
      hcMachineName: overrides.hcMachineName ?? (machineCode === "m1" ? null : "box2"),
      machineLabel: overrides.hcMachineName ?? (machineCode === "m1" ? "board-host" : "box2"),
      machineConnected: overrides.machineConnected ?? true,
    },
  };
}

function makeFakeBoardService(runtimes: ReadonlyMap<string, AgentRuntimeTarget>): BoardService {
  return {
    start: vi.fn(),
    stop: vi.fn(),
    listAgents: vi.fn(),
    markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(),
    listMachineStates: vi.fn(),
    pollMachinesOnce: vi.fn(),
    pruneExpiredCrashesOnce: vi.fn(),
    getAgentRuntime: (id) => runtimes.get(id) ?? null,
    getTerminalRuntime: vi.fn(),
    notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: vi.fn(),
    readTerminalScreen: vi.fn(),
    watchTerminalScreen: vi.fn(),
  };
}

const DUMMY_HERDR: HerdrClientPort = {
  start: vi.fn(),
  close: () => Promise.resolve(),
  isConnected: () => true,
  listTerminals: vi.fn(),
  listMachines: vi.fn(),
  execOnMachine: vi.fn(),
};

it("caches by (machine, repoRoot) across subdirectories, expires after TTL, and reloads on refresh", async () => {
  let nowMs = Date.parse("2026-12-11T10:00:00.000Z");
  const rootAgent = makeRuntime({ agentId: "m1:t1", cwd: "/repos/alpha" });
  const subAgent = makeRuntime({ agentId: "m1:t2", provider: "agy", cwd: "/repos/alpha/src" });
  const resolveRepoRoot = vi.fn<(t: GitRepoCommandTarget) => Promise<ResolveGitRepoRootResult>>(
    () => Promise.resolve({ ok: true, root: "/repos/alpha" }),
  );
  const listRepoFiles = vi.fn<(t: GitRepoCommandTarget) => Promise<ListGitRepoFilesResult>>(
    () => Promise.resolve({ ok: true, paths: ["README.md", "src/index.ts"], indexTruncated: false }),
  );

  const service = createAgentFilesService({
    boardService: makeFakeBoardService(
      new Map([
        [rootAgent.summary.id, rootAgent],
        [subAgent.summary.id, subAgent],
      ]),
    ),
    herdrClient: DUMMY_HERDR,
    logger: createNoopLogger(),
    gitTimeoutSeconds: 5,
    now: () => new Date(nowMs),
    resolveRepoRoot,
    listRepoFiles,
  });

  const first = await service.listFiles({ agentId: rootAgent.summary.id, query: "readme" });
  expect(first).toEqual({
    ok: true,
    output: {
      root: "/repos/alpha",
      files: [{ path: "README.md" }],
      truncated: false,
      indexTruncated: false,
      fetchedAt: "2026-12-11T10:00:00.000Z",
    },
  });

  // Subdirectory agent on the same machine shares the cached repo file list.
  const second = await service.listFiles({ agentId: subAgent.summary.id, query: "index" });
  expect(second.ok).toBe(true);
  expect(listRepoFiles).toHaveBeenCalledTimes(1);

  // Explicit refresh bypasses cache.
  nowMs += 5_000;
  await service.listFiles({ agentId: rootAgent.summary.id, refresh: true });
  expect(listRepoFiles).toHaveBeenCalledTimes(2);

  // Advancing past TTL expires the cache.
  nowMs += AGENT_FILES_CACHE_TTL_MS;
  await service.listFiles({ agentId: rootAgent.summary.id });
  expect(listRepoFiles).toHaveBeenCalledTimes(3);
});

it("coalesces concurrent requests and returns structured errors for missing agent, offline machine, or missing cwd", async () => {
  const agent = makeRuntime({ agentId: "m1:t1", cwd: "/repos/alpha" });
  const offline = makeRuntime({ agentId: "m2:t2", machineCode: "m2", machineConnected: false });
  const noTerm = makeRuntime({ agentId: "m1:t3", noTerminal: true });
  const deferred = Promise.withResolvers<ListGitRepoFilesResult>();
  const listRepoFiles = vi.fn<(t: GitRepoCommandTarget) => Promise<ListGitRepoFilesResult>>(
    () => deferred.promise,
  );
  const service = createAgentFilesService({
    boardService: makeFakeBoardService(
      new Map([
        [agent.summary.id, agent],
        [offline.summary.id, offline],
        [noTerm.summary.id, noTerm],
      ]),
    ),
    herdrClient: DUMMY_HERDR,
    logger: createNoopLogger(),
    gitTimeoutSeconds: 5,
    resolveRepoRoot: () => Promise.resolve({ ok: true, root: "/repos/alpha" }),
    listRepoFiles,
  });

  expect(await service.listFiles({ agentId: AgentIdSchema.parse("m1:missing") })).toEqual({
    ok: false,
    code: "AGENT_NOT_FOUND",
    agentId: "m1:missing",
  });
  expect(await service.listFiles({ agentId: offline.summary.id })).toEqual({
    ok: false,
    code: "MACHINE_UNREACHABLE",
    machineCode: "m2",
  });
  expect(await service.listFiles({ agentId: noTerm.summary.id })).toEqual({
    ok: false,
    code: "AGENT_FILES_UNAVAILABLE",
    reason: "terminal_cwd_unavailable",
  });

  const p1 = service.listFiles({ agentId: agent.summary.id, query: "alpha" });
  const p2 = service.listFiles({ agentId: agent.summary.id, query: "beta" });
  await vi.waitFor(() => {
    expect(listRepoFiles).toHaveBeenCalledTimes(1);
  });
  deferred.resolve({ ok: true, paths: ["alpha.ts", "beta.ts"], indexTruncated: true });
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(listRepoFiles).toHaveBeenCalledTimes(1);
  expect(r1.ok && r1.output.files.map((f) => f.path)).toEqual(["alpha.ts"]);
  expect(r1.ok && r1.output.indexTruncated).toBe(true);
  expect(r2.ok && r2.output.files.map((f) => f.path)).toEqual(["beta.ts"]);
});

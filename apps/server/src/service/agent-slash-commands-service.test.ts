import { AgentIdSchema, type AgentProvider, type MachineCode } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { ProbeClaudeSlashCommandsResult } from "../adapters/claude-slash-commands-probe.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createAgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";

function makeTerminalRecord(cwd: string) {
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
  const cwd = overrides.cwd ?? "/work/alpha";
  const hasTerminal = overrides.noTerminal !== true;
  return {
    summary: {
      id: agentId,
      terminalId: agentId,
      machineCode,
      machineLabel: null,
      projectId: `local:${machineCode}:0123456789abcdef`,
      name: "agent",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: overrides.provider ?? "claude_code",
      status: "idle",
      waitingKind: null,
      statusSince: "2026-12-10T00:00:00.000Z",
      activity: null,
      turnSeq: 1,
      ...(overrides.machineConnected === false ? { machineReachable: false } : {}),
    },
    project: {
      kind: "local",
      id: `local:${machineCode}:0123456789abcdef`,
      machineCode,
      name: "alpha",
    },
    terminal: hasTerminal ? makeTerminalRecord(cwd) : null,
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

const UNUSED_HERDR: HerdrClientPort = {
  start: vi.fn(),
  listTerminals: vi.fn(),
  listMachines: vi.fn(),
  execOnMachine: vi.fn(),
  isConnected: () => true,
  close: () => Promise.resolve(),
};

it("returns AGENT_NOT_FOUND, unsupported providers, MACHINE_UNREACHABLE, and missing cwd cleanly", async () => {
  const runtimes = new Map<string, AgentRuntimeTarget>([
    ["m1:codex1", makeRuntime({ agentId: "m1:codex1", provider: "codex" })],
    ["m1:other1", makeRuntime({ agentId: "m1:other1", provider: "other" })],
    ["m2:off", makeRuntime({ agentId: "m2:off", machineCode: "m2", machineConnected: false })],
    ["m1:nocwd", makeRuntime({ agentId: "m1:nocwd", noTerminal: true })],
  ]);
  const probeClaude = vi.fn();
  const probeAgy = vi.fn();
  const service = createAgentSlashCommandsService({
    boardService: makeFakeBoardService(runtimes),
    herdrClient: UNUSED_HERDR,
    logger: createNoopLogger(),
    probeTimeoutSeconds: 15,
    probeClaude,
    probeAgy,
  });

  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m1:missing") })).toEqual({
    ok: false, code: "AGENT_NOT_FOUND", agentId: "m1:missing",
  });
  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m1:codex1") })).toEqual({
    ok: true, output: { supported: false, commands: [], fetchedAt: null },
  });
  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m1:other1") })).toEqual({
    ok: true, output: { supported: false, commands: [], fetchedAt: null },
  });
  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m2:off") })).toEqual({
    ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2",
  });
  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m1:nocwd") })).toEqual({
    ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "terminal_cwd_unavailable",
  });
  expect(probeClaude).not.toHaveBeenCalled();
  expect(probeAgy).not.toHaveBeenCalled();
});

it("supports agy and keeps agy cache isolated from claude_code in the same directory", async () => {
  const runtimes = new Map<string, AgentRuntimeTarget>([
    ["m1:agy1", makeRuntime({ agentId: "m1:agy1", provider: "agy" })],
    ["m1:claude1", makeRuntime({ agentId: "m1:claude1", provider: "claude_code" })],
  ]);
  const probeClaude = vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      commands: [{ name: "claude-only", description: "Claude skill", argumentHint: null, aliases: [], builtin: false }],
    }),
  );
  const probeAgy = vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      commands: [{ name: "grill-me", description: "Grill plan", argumentHint: null, aliases: [], builtin: true }],
    }),
  );
  const service = createAgentSlashCommandsService({
    boardService: makeFakeBoardService(runtimes),
    herdrClient: UNUSED_HERDR,
    logger: createNoopLogger(),
    probeTimeoutSeconds: 15,
    probeClaude,
    probeAgy,
  });

  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m1:agy1") })).toMatchObject({
    ok: true, output: { supported: true, commands: [{ name: "grill-me", builtin: true }] },
  });
  expect(probeAgy).toHaveBeenCalledTimes(1);
  expect(probeClaude).not.toHaveBeenCalled();

  expect(await service.listSlashCommands({ agentId: AgentIdSchema.parse("m1:claude1") })).toMatchObject({
    ok: true, output: { supported: true, commands: [{ name: "claude-only", builtin: false }] },
  });
  expect(probeClaude).toHaveBeenCalledTimes(1);
});

it("does not cache failures and ignores stale inflight probe completion after refresh", async () => {
  const id = AgentIdSchema.parse("m1:t1");
  const runtimes = new Map<string, AgentRuntimeTarget>([[id, makeRuntime({ agentId: id })]]);
  let nowMs = Date.parse("2026-12-10T10:00:00.000Z");

  let resolveFirst!: (val: ProbeClaudeSlashCommandsResult) => void;
  const firstPromise = new Promise<ProbeClaudeSlashCommandsResult>((resolve) => {
    resolveFirst = resolve;
  });
  let callCount = 0;
  const probeClaude = vi.fn(() => {
    callCount += 1;
    if (callCount === 1) {
      return Promise.resolve({
        ok: false as const,
        code: "SLASH_COMMANDS_UNAVAILABLE" as const,
        reason: "probe_exited_nonzero",
      });
    }
    if (callCount === 2) return firstPromise;
    return Promise.resolve({
      ok: true as const,
      commands: [{ name: "fresh", description: "Fresh", argumentHint: null, aliases: [], builtin: false }],
    });
  });

  const service = createAgentSlashCommandsService({
    boardService: makeFakeBoardService(runtimes),
    herdrClient: UNUSED_HERDR,
    logger: createNoopLogger(),
    probeTimeoutSeconds: 15,
    now: () => new Date(nowMs),
    probeClaude,
  });

  expect(await service.listSlashCommands({ agentId: id })).toEqual({
    ok: false,
    code: "SLASH_COMMANDS_UNAVAILABLE",
    reason: "probe_exited_nonzero",
  });

  const slowPending = service.listSlashCommands({ agentId: id });
  nowMs += 1000;
  const freshRes = await service.listSlashCommands({ agentId: id, refresh: true });
  expect(freshRes).toMatchObject({ ok: true, output: { commands: [{ name: "fresh" }] } });

  nowMs += 1000;
  resolveFirst({
    ok: true,
    commands: [{ name: "stale", description: "Stale", argumentHint: null, aliases: [], builtin: false }],
  });
  await slowPending;

  const cachedAfter = await service.listSlashCommands({ agentId: id });
  expect(cachedAfter).toMatchObject({ ok: true, output: { commands: [{ name: "fresh" }] } });
  expect(probeClaude).toHaveBeenCalledTimes(3);
});

it("coalesces concurrent refresh=true requests onto an inflight refresh probe, never onto an earlier normal probe", async () => {
  const id = AgentIdSchema.parse("m1:t1");
  const runtimes = new Map<string, AgentRuntimeTarget>([[id, makeRuntime({ agentId: id })]]);
  let nowMs = Date.parse("2026-12-10T10:00:00.000Z");

  let resolveNormal!: (val: ProbeClaudeSlashCommandsResult) => void;
  const normalPromise = new Promise<ProbeClaudeSlashCommandsResult>((resolve) => {
    resolveNormal = resolve;
  });
  let resolveRefresh!: (val: ProbeClaudeSlashCommandsResult) => void;
  const refreshPromise = new Promise<ProbeClaudeSlashCommandsResult>((resolve) => {
    resolveRefresh = resolve;
  });
  let callCount = 0;
  const probeClaude = vi.fn(() => {
    callCount += 1;
    return callCount === 1 ? normalPromise : refreshPromise;
  });

  const service = createAgentSlashCommandsService({
    boardService: makeFakeBoardService(runtimes),
    herdrClient: UNUSED_HERDR,
    logger: createNoopLogger(),
    probeTimeoutSeconds: 15,
    now: () => new Date(nowMs),
    probeClaude,
  });

  const normalReq = service.listSlashCommands({ agentId: id });
  nowMs += 500;
  const refreshReq1 = service.listSlashCommands({ agentId: id, refresh: true });
  const refreshReq2 = service.listSlashCommands({ agentId: id, refresh: true });

  expect(probeClaude).toHaveBeenCalledTimes(2);

  resolveRefresh({
    ok: true,
    commands: [{ name: "refreshed", description: "Fresh", argumentHint: null, aliases: [], builtin: false }],
  });
  const [res1, res2] = await Promise.all([refreshReq1, refreshReq2]);
  expect(res1).toMatchObject({ ok: true, output: { commands: [{ name: "refreshed" }] } });
  expect(res2).toMatchObject({ ok: true, output: { commands: [{ name: "refreshed" }] } });

  nowMs += 500;
  resolveNormal({
    ok: true,
    commands: [{ name: "stale-normal", description: "Stale", argumentHint: null, aliases: [], builtin: false }],
  });
  await normalReq;

  const cached = await service.listSlashCommands({ agentId: id });
  expect(cached).toMatchObject({ ok: true, output: { commands: [{ name: "refreshed" }] } });
});

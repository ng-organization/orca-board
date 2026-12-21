import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrFactEvent,
  HerdrMachineView,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createProjectResolver, type ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const CREATED_MS = Date.parse("2026-12-20T08:00:00.000Z");

class ScriptableHerdrClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  machines: HerdrMachineView[] = [];
  terminals: HerdrTerminal[] = [];
  execResult = () => Promise.resolve(fakeHcExecResult({ timedOut: true, code: null, ms: 5000 }));

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({
      source: "initial",
      seq: 1,
      terminals: [...this.terminals],
      machines: [...this.machines],
    });
  }
  listTerminals() { return Promise.resolve({ terminals: [...this.terminals], hidden_finished: 0, machines: [...this.machines] }); }
  listMachines() { return Promise.resolve([...this.machines]); }
  execOnMachine() { return this.execResult(); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
  emit(event: HerdrFactEvent): Promise<void> {
    return this.handlers?.onEvent(event) ?? Promise.resolve();
  }
}

function makeTerminal(address: string, cwd: string): HerdrTerminal {
  return {
    address, name: `ai-${address}`, parent: null, labels: {}, argv: ["claude"], cwd,
    state: "live", created_ms: CREATED_MS, title: "", turn: 1, reported: true,
    status: { state: "idle", app: "claude-code" }, status_ms: CREATED_MS,
    foreground: { pid: 100, name: "claude", argv: ["claude"], cwd },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.useRealTimers();
});

async function setupBoard(params: {
  readonly terminals: HerdrTerminal[];
  readonly machines?: HerdrMachineView[];
  readonly runLocalGit: (cwd: string, args: readonly string[]) => Promise<
    | { readonly ok: true; readonly stdout: string }
    | { readonly ok: false; readonly kind: "git_exit" | "transient"; readonly reason: string; readonly durationMs?: number }
  >;
}): Promise<{
  readonly client: ScriptableHerdrClient;
  readonly resolver: ProjectResolverPort;
  readonly service: BoardService;
  readonly store: StoragePort;
}> {
  const client = new ScriptableHerdrClient();
  client.terminals = params.terminals;
  client.machines = params.machines ?? [];
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const resolver = createProjectResolver({
    herdrClient: client,
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [1_000, 2_000],
    random: () => 1,
    logger,
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: params.runLocalGit,
  });
  const now = () => new Date(CREATED_MS + 60_000);
  const service = createBoardService({
    herdrClient: client,
    projectResolver: resolver,
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now }),
    logger,
    activityThrottleMs: 400,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 600_000,
    now,
  });
  cleanups.push(async () => {
    await service.stop();
    resolver.dispose?.();
    store.close();
  });
  await service.start();
  return { client, resolver, service, store };
}

it("clears retry timers when terminal changes foreground cwd, is removed, or remote machine disconnects", async () => {
  vi.useFakeTimers();
  const { client, service } = await setupBoard({
    terminals: [makeTerminal("t1", "/work/broken-a"), makeTerminal("box2/t2", "/remote/broken-b")],
    machines: [{ id: "box2-id", name: "box2", session: "s", host: "box2", target: "box2", version: "0.1.23", state: "connected" }],
    runLocalGit: (cwd, args) => {
      if (cwd === "/work/healthy-c") {
        return Promise.resolve({
          ok: true,
          stdout: args.includes("--git-common-dir") ? "/work/healthy-c/.git" : "https://github.com/org/healthy-c.git",
        });
      }
      return Promise.resolve({ ok: false, kind: "transient", reason: "local_git_timeout", durationMs: 3000 });
    },
  });
  // 2 service intervals (machinePoll + crashPrune) + 2 project retry timers (t1, box2/t2) = 4 timers.
  expect(vi.getTimerCount()).toBe(4);

  // Foreground cwd changes from /work/broken-a to /work/healthy-c -> old broken-a retry timer is cleared.
  await client.emit({
    seq: 2, type: "foreground", terminal: "t1",
    data: { pid: 101, name: "claude", argv: ["claude"], cwd: "/work/healthy-c" },
  });
  expect(vi.getTimerCount()).toBe(3);

  // Remote machine disconnects -> box2/t2 retry timer is cleared.
  client.machines = [{ id: "box2-id", name: "box2", session: "s", host: "box2", target: "box2", version: "0.1.23", state: "unreachable" }];
  await service.pollMachinesOnce();
  expect(vi.getTimerCount()).toBe(2);

  // Stop clears the 2 service intervals as well -> 0 timers remain.
  await service.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not leave a retry timer when terminal is removed while initial project resolution is still in flight", async () => {
  vi.useFakeTimers();
  const releaseRef: { fn: (() => void) | null } = { fn: null };
  const { client, service } = await setupBoard({
    terminals: [],
    runLocalGit: () =>
      new Promise((resolveOutcome) => {
        releaseRef.fn = () => {
          resolveOutcome({ ok: false, kind: "transient", reason: "local_git_timeout", durationMs: 3000 });
        };
      }),
  });
  // Only the 2 service intervals exist initially.
  expect(vi.getTimerCount()).toBe(2);

  // Start creating t1 (blocks inside in-flight git probe), then queue removal before git responds.
  const createPromise = client.emit({
    seq: 2, type: "created", terminal: "t1", data: makeTerminal("t1", "/work/vanished"),
  });
  await Promise.resolve();
  await Promise.resolve();
  const removePromise = client.emit({ seq: 3, type: "removed", terminal: "t1", data: null });

  releaseRef.fn?.();
  await Promise.all([createPromise, removePromise]);

  // No retry timer for /work/vanished may remain after the removal completes.
  expect(vi.getTimerCount()).toBe(2);
  await service.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not schedule a retry timer when terminal is removed while an async background retry is in flight", async () => {
  vi.useFakeTimers();
  let attempt = 0;
  const releaseSecondRef: { fn: (() => void) | null } = { fn: null };
  const { client, service } = await setupBoard({
    terminals: [makeTerminal("t1", "/work/vanished-bg")],
    runLocalGit: () => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve({ ok: false, kind: "transient", reason: "local_git_timeout", durationMs: 3000 });
      }
      return new Promise((resolveOutcome) => {
        releaseSecondRef.fn = () => {
          resolveOutcome({ ok: false, kind: "transient", reason: "local_git_timeout", durationMs: 3000 });
        };
      });
    },
  });
  expect(vi.getTimerCount()).toBe(3);

  // Advance timer so background retry #2 starts and blocks in flight outside workQueue.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(attempt).toBe(2);
  expect(vi.getTimerCount()).toBe(2);

  // Remove t1 while background retry #2 is still running, then resolve retry #2 with transient failure.
  await client.emit({ seq: 2, type: "removed", terminal: "t1", data: null });
  releaseSecondRef.fn?.();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();

  // Active checker must reject scheduling retry #3 -> only the 2 service intervals remain.
  expect(vi.getTimerCount()).toBe(2);
  await service.stop();
  expect(vi.getTimerCount()).toBe(0);
});

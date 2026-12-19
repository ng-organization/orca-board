import {
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  deriveLocalProjectId,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  HerdrTerminalSchema,
  type HerdrClientHandlers,
  type HerdrClientPort,
  type HerdrCoreInfo,
  type HerdrMachineView,
  type HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import {
  MachineRegistry,
  extractTerminalLabel,
  resolveParentTerminalId,
} from "./board-machine-registry.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const CREATED_MS = Date.parse("2026-12-09T10:00:00.000Z");

function makeRecord(
  address: string,
  ai: boolean,
  extra: { readonly parent?: string | null; readonly labels?: Readonly<Record<string, string>> } = {},
): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address,
    name: address.replace("/", "-"),
    parent: extra.parent ?? null,
    labels: extra.labels ?? {},
    argv: ai ? ["claude"] : ["zsh"],
    cwd: "/work/demo",
    state: "live",
    created_ms: CREATED_MS,
    title: ai ? "" : "zsh",
    turn: ai ? 1 : 0,
    reported: ai,
    status: ai ? { state: "working", app: "claude-code", msg: "Working" } : null,
    status_ms: ai ? CREATED_MS : null,
    foreground: ai ? null : { pid: 100, name: "zsh", argv: ["zsh"], cwd: "/work/demo" },
  });
}

class FakeHerdr implements HerdrClientPort {
  private readonly terminals: readonly HerdrTerminal[];
  private readonly machines: readonly HerdrMachineView[];
  private readonly localCore: HerdrCoreInfo | undefined;
  private handlers: HerdrClientHandlers | null = null;
  private seq = 1;

  constructor(
    terminals: readonly HerdrTerminal[],
    machines: readonly HerdrMachineView[] = [],
    localCore?: HerdrCoreInfo,
  ) {
    this.terminals = terminals;
    this.machines = machines;
    this.localCore = localCore;
  }

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({
      source: "initial",
      seq: 1,
      terminals: this.terminals,
      machines: this.machines,
      ...(this.localCore !== undefined ? { localCore: this.localCore } : {}),
    });
  }

  async emit(type: string, terminal: string, data: unknown): Promise<void> {
    this.seq += 1;
    await this.handlers?.onEvent({ seq: this.seq, type, terminal, data });
  }

  listTerminals() {
    return Promise.resolve({
      terminals: [...this.terminals],
      hidden_finished: 0,
      machines: [...this.machines],
    });
  }

  listMachines() {
    return Promise.resolve([...this.machines]);
  }

  execOnMachine() {
    return Promise.resolve(fakeHcExecResult());
  }

  isConnected(): boolean {
    return true;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

function createHarness(
  terminals: readonly HerdrTerminal[],
  machines: readonly HerdrMachineView[] = [],
  localCore?: HerdrCoreInfo,
  now: () => Date = () => new Date(CREATED_MS),
) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const herdr = new FakeHerdr(terminals, machines, localCore);
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const board = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: (input) =>
        Promise.resolve({
          kind: "local",
          id: deriveLocalProjectId(input.machineCode, input.cwd),
          machineCode: input.machineCode,
          name: "demo",
        }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger,
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now,
  });
  return { board, herdr, store };
}

it("resolves bare remote parent, unique hostname, name/id precedence over host, ambiguous host, localCore, and malformed parent", () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const registry = new MachineRegistry(store);
  registry.setLocalCore({ id: "local-core-id", name: "local-core-host" });
  const machines: HerdrMachineView[] = [
    { name: "alpha", target: "ssh-alpha", id: "alpha-id", host: "host-alpha", session: null, version: "0.1.23", state: "connected" },
    { name: "beta", target: "ssh-beta", id: "beta-id", host: "host-beta", session: null, version: "0.1.23", state: "connected" },
    { name: "gamma", target: "ssh-gamma", id: "gamma-id", host: "shared-host", session: null, version: "0.1.23", state: "connected" },
    { name: "delta", target: "ssh-delta", id: "delta-id", host: "shared-host", session: null, version: "0.1.23", state: "connected" },
    { name: "epsilon", target: "ssh-epsilon", id: "epsilon-id", host: "beta", session: null, version: "0.1.23", state: "connected" },
  ];
  registry.sync(machines, "2026-12-09T10:00:00.000Z", true);

  const alphaCode = registry.resolveForAddress("alpha/t1")?.machineCode;
  const betaCode = registry.resolveForAddress("beta/t1")?.machineCode;
  expect(alphaCode).toBeDefined();
  expect(betaCode).toBeDefined();
  if (alphaCode === undefined || betaCode === undefined) return;

  const resolve = (rawParent: string | null, owner = betaCode) =>
    resolveParentTerminalId({
      rawParent,
      ownerMachineCode: owner,
      resolvePrefixMachineCode: (p) => registry.resolveMachineCodeForParentPrefix(p),
    });

  // Bare tN on a remote machine refers to the controller core (m1) in herdr-core 0.1.23
  expect(resolve("t7", betaCode)).toBe("m1:t7");
  // Unique hostname match (cross-machine and same-machine)
  expect(resolve("host-alpha/t4", betaCode)).toBe(`${alphaCode}:t4`);
  expect(resolve("host-alpha/t4", LOCAL_MACHINE_CODE)).toBe(`${alphaCode}:t4`);
  // Machine name / id takes precedence over another machine's host ("beta" is beta.name and epsilon.host)
  expect(resolve("beta/t4", LOCAL_MACHINE_CODE)).toBe(`${betaCode}:t4`);
  expect(resolve("alpha-id/t4", LOCAL_MACHINE_CODE)).toBe(`${alphaCode}:t4`);
  // Local core id and name normalize to m1
  expect(resolve("local-core-host/t1", betaCode)).toBe("m1:t1");
  expect(resolve("local-core-id/t1", LOCAL_MACHINE_CODE)).toBe("m1:t1");
  // Ambiguous shared hostname -> null
  expect(resolve("shared-host/t4", LOCAL_MACHINE_CODE)).toBeNull();
  // Unknown machine and malformed values -> null without throwing
  expect(resolve("unknown/t1", LOCAL_MACHINE_CODE)).toBeNull();
  expect(resolve("", MachineCodeSchema.parse("m1"))).toBeNull();
  expect(resolve("/t1", MachineCodeSchema.parse("m1"))).toBeNull();
  expect(resolve("alpha/", MachineCodeSchema.parse("m1"))).toBeNull();
  expect(resolve("alpha/sub/t1", MachineCodeSchema.parse("m1"))).toBeNull();
  expect(resolve("alpha/???", MachineCodeSchema.parse("m1"))).toBeNull();

  store.close();
});

it("truncates role/group labels by UTF-16 code units without splitting emoji surrogate pairs", () => {
  const emoji = "😀"; // 2 UTF-16 code units (0xD83D 0xDE00)
  expect(emoji).toHaveLength(2);

  // Boundary lands inside surrogate pair (index 119 = high surrogate, index 120 = low surrogate) -> 119
  const splitAt119 = `${"a".repeat(119)}${emoji}`;
  const cut119 = extractTerminalLabel({ role: splitAt119 }, "role");
  expect(cut119).toBe("a".repeat(119));
  expect(cut119).toHaveLength(119);

  // Emoji finishes right at 120 (indices 118..119) -> keeps complete emoji (length 120)
  const fitAt120 = `${"a".repeat(118)}${emoji}z`;
  const cut120 = extractTerminalLabel({ group: fitAt120 }, "group");
  expect(cut120).toBe(`${"a".repeat(118)}${emoji}`);
  expect(cut120).toHaveLength(120);

  // 61 emojis (122 units) -> 60 emojis (120 units); 1 ASCII + 60 emojis (121 units) -> 119 units
  expect(extractTerminalLabel({ role: emoji.repeat(61) }, "role")).toBe(emoji.repeat(60));
  const oddEmojis = `a${emoji.repeat(60)}`;
  const cutOdd = extractTerminalLabel({ group: oddEmojis }, "group");
  expect(cutOdd).toBe(`a${emoji.repeat(59)}`);
  expect(cutOdd).toHaveLength(119);

  // Empty or missing -> null
  expect(extractTerminalLabel({ role: "" }, "role")).toBeNull();
  expect(extractTerminalLabel({}, "group")).toBeNull();
});

it("resolves bare remote parent, hostname parent, localCore parent, emoji groupLabel, and crashed agent parent/labels in board snapshots", async () => {
  const remoteMachine: HerdrMachineView = {
    name: "box", target: "ssh-box", id: "core-id-box-1", host: "box-hostname",
    session: "default", version: "0.1.23", state: "connected",
  };
  const crashedChild = HerdrTerminalSchema.parse({
    address: "t9", name: "crashed-ai", parent: "t1", labels: { role: "builder", group: "team-a" },
    argv: ["claude"], cwd: "/work/demo", state: "finished", exit_code: 1,
    created_ms: CREATED_MS, finished_ms: CREATED_MS + 500, title: "", turn: 1, reported: true, status: null,
  });
  const h = createHarness(
    [
      makeRecord("t1", true, { labels: { role: "lead", group: `${"g".repeat(119)}😀` } }),
      makeRecord("box/t4", true, { parent: "local-host-name/t1" }),
      makeRecord("box/t5", false, { parent: "box/t4" }),
      makeRecord("box/t6", true, { parent: "box-hostname/t4" }),
      makeRecord("box/t7", true, { parent: "t1" }),
      crashedChild,
    ],
    [remoteMachine],
    { id: "local-core-1", name: "local-host-name" },
  );
  await h.board.start();

  const listed = h.board.listAgents({ kind: "owner" });
  const agents = listed.projects.flatMap((p) => p.agents);
  const plains = listed.projects.flatMap((p) => p.terminals ?? []);
  const boxT4 = agents.find((a) => a.id.endsWith(":t4"));
  const boxCode = boxT4?.machineCode;
  expect(boxCode).toBeDefined();
  expect(boxCode).not.toBe("m1");
  expect(boxT4?.parentTerminalId).toBe("m1:t1");
  expect(plains.find((t) => t.id === `${String(boxCode)}:t5`)?.parentTerminalId).toBe(`${String(boxCode)}:t4`);
  expect(agents.find((a) => a.id === `${String(boxCode)}:t6`)?.parentTerminalId).toBe(`${String(boxCode)}:t4`);
  expect(agents.find((a) => a.id === `${String(boxCode)}:t7`)?.parentTerminalId).toBe("m1:t1");
  expect(agents.find((a) => a.id === "m1:t1")?.groupLabel).toBe("g".repeat(119));
  expect(agents.find((a) => a.id === "m1:t9")).toMatchObject({
    status: "error", parentTerminalId: "m1:t1", roleLabel: "builder", groupLabel: "team-a",
  });

  await h.board.stop();
  h.store.close();
});

it("emits upserts on plain & AI label changes, deduplicates identical labels, and preserves parent on record-bearing labels event", async () => {
  const h = createHarness([
    makeRecord("t1", true, { labels: { role: "lead" } }),
    makeRecord("t2", false, { parent: "t1", labels: { group: "team-x" } }),
    makeRecord("t3", true, { parent: "t1", labels: { role: "worker", group: "team-x" } }),
  ]);
  await h.board.start();

  const ac = new AbortController();
  const stream = h.board.subscribeEvents(undefined, ac.signal);
  expect((await stream.next()).value?.kind).toBe("snapshot");

  const nextFrame = async (): Promise<Segment5BoardEvent> => {
    const item = await stream.next();
    if (item.done === true) throw new Error("stream ended early");
    return item.value;
  };

  await h.herdr.emit("labels", "t2", { labels: { role: "shell-helper", group: "team-y" } });
  await h.herdr.emit("labels", "t2", { labels: { role: "shell-helper", group: "team-y" } });
  await h.herdr.emit("labels", "t3", {
    labels: { role: "fixer", group: "" },
    record: {
      address: "t3", name: "t3", labels: { role: "fixer", group: "" }, argv: ["claude"],
      cwd: "/work/demo", state: "live", created_ms: CREATED_MS, title: "", turn: 1,
      reported: true, status: { state: "working", app: "claude-code", msg: "Working" },
      status_ms: CREATED_MS, foreground: null,
    },
  });

  expect(await nextFrame()).toMatchObject({
    kind: "terminal_upserted",
    terminal: { id: "m1:t2", parentTerminalId: "m1:t1", roleLabel: "shell-helper", groupLabel: "team-y" },
  });
  expect(await nextFrame()).toMatchObject({
    kind: "agent_upserted",
    agent: { id: "m1:t3", parentTerminalId: "m1:t1", roleLabel: "fixer", groupLabel: null },
  });

  ac.abort();
  await h.board.stop();
  h.store.close();
});

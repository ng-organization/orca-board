import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MarkAgentReadOutputSchema,
  ProjectIdSchema,
  SubscribePushOutputSchema,
  parseJson,
  type AgentSummary,
  type ProjectSummary,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrMachineState,
  HerdrMachineView,
  HerdrSnapshotPayload,
  HerdrStatus,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import type { ApiResult, TestClock } from "../device-pairing-test-fixture.ts";
import { deviceApi, pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { readMembers } from "./agent-machine-reachable-test-fixture.ts";
import {
  createPushInbox,
  createSubscription,
  openPush,
  subscribeBody,
  type FakeSubscription,
  type PushInbox,
} from "./alerts-push-inbox-test-fixture.ts";
import { FAST_RULES, SETTLE } from "./alerts-server-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

export interface AgentHandle {
  readonly address: string;
  readonly id: string;
  readonly name: string;
}

export const LOCAL_WORKER: AgentHandle = { address: "t1", id: "m1:t1", name: "lark-worker" };
export const LOCAL_LEAD: AgentHandle = { address: "t1", id: "m1:t1", name: "fern-lead" };
export const REMOTE_MACHINE = "cedar-box";
export const REMOTE_WORKER: AgentHandle = {
  address: "cedar-box/t1",
  id: "m2:t1",
  name: "moss-remote",
};

const PROJECT: ProjectSummary = {
  kind: "remote_repo",
  id: ProjectIdSchema.parse(`repo:${"c3d48".repeat(4)}`),
  machineCode: null,
  name: "meadow-app",
};

const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";

export interface BackgroundTerminalSeed {
  readonly address: string;
  readonly name: string;
  readonly parent?: string | null;
  readonly turn?: number;
  readonly reported?: boolean;
  readonly status: HerdrStatus | null;
  readonly records?: Readonly<Record<string, HerdrStatus>>;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface StatusUpdateInput {
  readonly status: HerdrStatus | null;
  readonly records?: Readonly<Record<string, HerdrStatus>>;
  readonly reported?: boolean;
}

function buildSeedTerminal(seed: BackgroundTerminalSeed, index: number, workDir: string): HerdrTerminal {
  const pid = 710_000 + index;
  const nowMs = Date.now();
  return {
    address: seed.address,
    name: seed.name,
    parent: seed.parent ?? null,
    labels: { ...(seed.labels ?? {}) },
    argv: ["claude"],
    cwd: workDir,
    state: "live",
    created_ms: nowMs - 60_000,
    title: "Verify background task handling",
    turn: seed.turn ?? 0,
    reported: seed.reported ?? true,
    pid,
    cols: 120,
    rows: 40,
    status: seed.status,
    status_ms: seed.status !== null ? nowMs - 20_000 : null,
    ...(seed.records !== undefined ? { records: { ...seed.records } } : {}),
    foreground: { pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
}

function toMachineView(name: string, state: HerdrMachineState): HerdrMachineView {
  return {
    name,
    target: name,
    id: `core-${name}`,
    host: `${name}.example.invalid`,
    version: "0.0.0-test",
    state,
  };
}

export class BackgroundStatusCore {
  private handlers: HerdrClientHandlers | null = null;
  private seq = 1;
  private listFailure: Error | null = null;
  private readonly terminals = new Map<string, HerdrTerminal>();
  private readonly machineStates = new Map<string, HerdrMachineState>();

  constructor(
    seeds: readonly BackgroundTerminalSeed[],
    machines: Readonly<Record<string, HerdrMachineState>>,
    workDir: string,
  ) {
    seeds.forEach((seed, index) => {
      this.terminals.set(seed.address, buildSeedTerminal(seed, index, workDir));
    });
    for (const [name, state] of Object.entries(machines)) {
      this.machineStates.set(name, state);
    }
  }

  readonly client: HerdrClientPort = {
    start: async (handlers) => {
      this.handlers = handlers;
      await handlers.onSnapshot(this.snapshot("initial"));
    },
    listTerminals: () => {
      if (this.listFailure !== null) {
        return Promise.reject(this.listFailure);
      }
      return Promise.resolve({
        terminals: [...this.terminals.values()],
        hidden_finished: 0,
        machines: this.machineViews(),
      });
    },
    listMachines: () => Promise.resolve(this.machineViews()),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };

  async reportStatus(address: string, input: StatusUpdateInput): Promise<void> {
    const current = this.terminals.get(address);
    if (current === undefined || this.handlers === null) {
      throw new Error(`missing terminal ${address} or core not started`);
    }
    const leavingWorking = current.status?.state === "working" && input.status?.state !== "working";
    const nextTurn = leavingWorking ? current.turn + 1 : current.turn;
    const statusMs = Date.now();
    const reported = input.reported ?? current.reported;
    const nextTerminal: HerdrTerminal = {
      ...current,
      turn: nextTurn,
      reported,
      status: input.status,
      status_ms: statusMs,
    };
    if (input.records !== undefined) {
      nextTerminal.records = { ...input.records };
    } else {
      delete nextTerminal.records;
    }
    this.terminals.set(address, nextTerminal);
    this.seq += 1;
    await this.handlers.onEvent({
      seq: this.seq,
      type: "status",
      terminal: address,
      data: {
        status: input.status,
        ...(input.records !== undefined ? { records: { ...input.records } } : {}),
        reported,
        status_ms: statusMs,
      },
    });
    if (leavingWorking) {
      this.seq += 1;
      await this.handlers.onEvent({
        seq: this.seq,
        type: "turn",
        terminal: address,
        data: { turn: nextTurn, state: input.status?.state ?? null },
      });
    }
  }

  setMachineState(name: string, state: HerdrMachineState): void {
    this.machineStates.set(name, state);
  }

  failListTerminals(error: Error | null): void {
    this.listFailure = error;
  }

  async resendSnapshot(): Promise<void> {
    if (this.handlers === null) {
      throw new Error("core not started");
    }
    this.seq += 1;
    await this.handlers.onSnapshot(this.snapshot("reconnect"));
  }

  private machineViews(): HerdrMachineView[] {
    return [...this.machineStates.entries()].map(([name, state]) => toMachineView(name, state));
  }

  private snapshot(source: "initial" | "reconnect"): HerdrSnapshotPayload {
    return {
      source,
      seq: this.seq,
      terminals: [...this.terminals.values()],
      machines: this.machineViews(),
    };
  }
}

function createOffsetClock(): TestClock {
  let offsetMs = 0;
  return {
    now: () => new Date(Date.now() + offsetMs),
    advance: (ms) => {
      offsetMs += ms;
    },
    offsetIso: (ms) => new Date(Date.now() + offsetMs + ms).toISOString(),
  };
}

export interface BackgroundStatusEnv {
  readonly server: RunningServer;
  readonly core: BackgroundStatusCore;
  readonly inbox: PushInbox;
  readonly phone: FakeSubscription;
  readonly stream: BoardStream;
}

export interface BootBackgroundStatusOptions {
  readonly seeds: readonly BackgroundTerminalSeed[];
  readonly machines?: Readonly<Record<string, HerdrMachineState>>;
}

const cleanups: Array<() => void | Promise<void>> = [];

export async function stopBackgroundStatusEnvs(): Promise<void> {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
}

export async function bootBackgroundStatusServer(
  options: BootBackgroundStatusOptions,
): Promise<BackgroundStatusEnv> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-bg-status-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const workDir = join(root, "meadow-app");
  const homeDir = join(root, "pat-home");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const privateConfigPath = join(root, "private-gitleaks.toml");
  writeFileSync(privateConfigPath, "# empty private config for isolated tests\n", "utf8");

  const core = new BackgroundStatusCore(options.seeds, options.machines ?? {}, workDir);
  const inbox = createPushInbox();
  const clock = createOffsetClock();
  const server = await startServer({
    configOptions: {
      env: {
        ORCA_HOME: join(root, "orca-home"),
        ORCA_PORT: "0",
        ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
      },
      homeDir,
      readFileText: () => FAST_TOML,
    },
    herdrClient: core.client,
    projectResolver: {
      resolveProject: () => Promise.resolve(PROJECT),
      clearCache: () => undefined,
    },
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
    now: clock.now,
    alerts: {
      pushFetch: inbox.fetch,
      privacy: { scanLines: () => Promise.resolve({ kind: "clean" }), privateConfigPath },
      rules: FAST_RULES,
    },
  });
  cleanups.push(() => server.stop());

  const paired = await pairNamedDevice(server, clock, "PocketPhone");
  const phone = createSubscription("web.push.apple.com", "pocket-phone");
  const subRes = await deviceApi(server, "POST", "/alerts/push/subscribe", {
    token: paired.token,
    body: subscribeBody(phone, "mobile"),
  });
  expect(subRes.status).toBe(200);
  parseJson(subRes.text, SubscribePushOutputSchema);

  const stream = await BoardStream.open(server, null);
  cleanups.push(() => {
    stream.close();
  });
  await vi.waitFor(() => {
    expect(stream.frames.some((frame) => frame.data?.["kind"] === "snapshot")).toBe(true);
  }, SETTLE);

  return { server, core, inbox, phone, stream };
}

export async function readAgentOnServer(
  env: BackgroundStatusEnv,
  agentId: string,
): Promise<AgentSummary> {
  const members = await readMembers(env.server);
  const agent = members.get(agentId);
  if (agent === undefined) {
    throw new Error(`agent ${agentId} not listed on /api/agents`);
  }
  return agent;
}

export async function markAgentReadOverHttp(
  env: BackgroundStatusEnv,
  agentId: string,
): Promise<void> {
  const res = await deviceApi(
    env.server,
    "POST",
    `/agents/${encodeURIComponent(agentId)}/read`,
    { token: env.server.ownerToken, body: {} },
  );
  expect(res.status).toBe(200);
  parseJson(res.text, MarkAgentReadOutputSchema);
}

export function callOwnerGet(env: BackgroundStatusEnv, path: string): Promise<ApiResult> {
  return deviceApi(env.server, "GET", path, { token: env.server.ownerToken });
}

export async function waitForDecryptedPushes(
  env: BackgroundStatusEnv,
  expectedCount: number,
): Promise<readonly string[]> {
  await vi.waitFor(() => {
    expect(env.inbox.to(env.phone.endpoint)).toHaveLength(expectedCount);
  }, SETTLE);
  return env.inbox.to(env.phone.endpoint).map((item) => openPush(item, env.phone).payload.body);
}

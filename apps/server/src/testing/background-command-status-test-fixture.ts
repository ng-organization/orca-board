import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ListAgentsOutputSchema,
  MarkAgentReadOutputSchema,
  ProjectIdSchema,
  SubscribePushOutputSchema,
  parseJson,
  type AgentSummary,
  type ProjectSummary,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import type {
  HerdrListResult,
  HerdrMachineState,
  HerdrMachineView,
  HerdrStatus,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createClock, type ApiResult } from "../device-pairing-test-fixture.ts";
import { deviceApi, pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { terminal } from "../service/board-activity-1124-test-fixture.ts";
import { FakeHerdrClient } from "../service/board-service-agent-writes-test-fixture.ts";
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
import { call, okJson, onCleanup, runCleanups } from "./work-group-server-test-fixture.ts";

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
  readonly statusMs?: number;
}

export interface ReportFakeTerminalStatusOptions {
  readonly terminals: HerdrTerminal[];
  readonly address: string;
  readonly input: StatusUpdateInput;
  readonly onStatus: (
    address: string,
    payload: {
      readonly status: HerdrStatus | null;
      readonly records?: Readonly<Record<string, HerdrStatus>>;
      readonly reported: boolean;
      readonly status_ms: number;
    },
  ) => Promise<void>;
  readonly onTurn: (
    address: string,
    payload: {
      readonly turn: number;
      readonly state: HerdrStatus["state"] | null;
    },
  ) => Promise<void>;
}

export async function reportFakeTerminalStatus(
  options: ReportFakeTerminalStatusOptions,
): Promise<void> {
  const { terminals, address, input, onStatus, onTurn } = options;
  const index = terminals.findIndex((item) => item.address === address);
  const current = terminals[index];
  if (current === undefined) {
    throw new Error(`missing terminal ${address}`);
  }
  const leavingWorking = current.status?.state === "working" && input.status?.state !== "working";
  const nextTurn = leavingWorking ? current.turn + 1 : current.turn;
  const statusMs = input.statusMs ?? Date.now();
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
  terminals[index] = nextTerminal;
  await onStatus(address, {
    status: input.status,
    ...(input.records !== undefined ? { records: { ...input.records } } : {}),
    reported,
    status_ms: statusMs,
  });
  if (leavingWorking) {
    await onTurn(address, { turn: nextTurn, state: input.status?.state ?? null });
  }
}

function buildSeedTerminal(seed: BackgroundTerminalSeed, index: number, workDir: string): HerdrTerminal {
  const pid = 710_000 + index;
  const nowMs = Date.now();
  return terminal(seed.address, {
    name: seed.name,
    parent: seed.parent ?? null,
    labels: { ...(seed.labels ?? {}) },
    cwd: workDir,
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
  });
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

export class BackgroundStatusCore extends FakeHerdrClient {
  private listFailure: Error | null = null;
  private snapshotSeq = 1_000;

  constructor(
    seeds: readonly BackgroundTerminalSeed[],
    machines: Readonly<Record<string, HerdrMachineState>>,
    workDir: string,
  ) {
    super(
      Object.entries(machines).map(([name, state]) => toMachineView(name, state)),
      seeds.map((seed, index) => buildSeedTerminal(seed, index, workDir)),
    );
  }

  override listTerminals(): Promise<HerdrListResult> {
    return this.listFailure !== null ? Promise.reject(this.listFailure) : super.listTerminals();
  }

  async reportStatus(address: string, input: StatusUpdateInput): Promise<void> {
    await reportFakeTerminalStatus({
      terminals: this.terminals,
      address,
      input,
      onStatus: (addr, payload) => this.emit("status", addr, payload),
      onTurn: (addr, payload) => this.emit("turn", addr, payload),
    });
  }

  setMachineState(name: string, state: HerdrMachineState): void {
    const view = toMachineView(name, state);
    const index = this.machines.findIndex((item) => item.name === name);
    if (index >= 0) {
      this.machines[index] = view;
    } else {
      this.machines.push(view);
    }
  }

  failListTerminals(error: Error | null): void {
    this.listFailure = error;
  }

  async resendSnapshot(): Promise<void> {
    if (this.handlers === null) {
      throw new Error("core not started");
    }
    this.snapshotSeq += 1;
    await this.handlers.onSnapshot({
      source: "reconnect",
      seq: this.snapshotSeq,
      terminals: this.terminals,
      machines: this.machines,
    });
  }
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

export function stopBackgroundStatusEnvs(): Promise<void> {
  return runCleanups();
}

export async function bootBackgroundStatusServer(
  options: BootBackgroundStatusOptions,
): Promise<BackgroundStatusEnv> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-bg-status-")));
  onCleanup(() => {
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
  const clock = createClock();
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
    herdrClient: core,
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
  onCleanup(() => server.stop());

  const paired = await pairNamedDevice(server, clock, "PocketPhone");
  const phone = createSubscription("web.push.apple.com", "pocket-phone");
  const subRes = await deviceApi(server, "POST", "/alerts/push/subscribe", {
    token: paired.token,
    body: subscribeBody(phone, "mobile"),
  });
  expect(subRes.status).toBe(200);
  parseJson(subRes.text, SubscribePushOutputSchema);

  const stream = await BoardStream.open(server, null);
  onCleanup(() => {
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
  const listed = ListAgentsOutputSchema.parse(
    okJson(await call(env.server, "GET", "/agents"), "agents.list"),
  );
  const agent = listed.projects.flatMap((project) => project.agents).find((item) => item.id === agentId);
  if (agent === undefined) {
    throw new Error(`agent ${agentId} not listed on /api/agents`);
  }
  return agent;
}

export async function markAgentReadOverHttp(
  env: BackgroundStatusEnv,
  agentId: string,
): Promise<void> {
  MarkAgentReadOutputSchema.parse(
    okJson(
      await call(env.server, "POST", `/agents/${encodeURIComponent(agentId)}/read`, {}),
      "agents.markRead",
    ),
  );
}

export function callOwnerGet(env: BackgroundStatusEnv, path: string): Promise<ApiResult> {
  return call(env.server, "GET", path);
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

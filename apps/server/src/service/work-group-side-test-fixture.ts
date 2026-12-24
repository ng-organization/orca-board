import {
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  type AccountBindingEntry,
  type AiProgramEntry,
  type Identity,
  type RoleEntry,
} from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrMachineView, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { StartSideTaskDeps } from "./work-group-side.ts";

export const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");

export const LIAISON_ROLE: RoleEntry = {
  id: "liaison",
  layer: 1,
  displayName: "Liaison",
  summary: "Liaison",
  invocation: "cli",
  aiProgram: "claude_code",
  model: "claude-opus-5-5",
  canSpawnChildren: false,
  mustDifferVendorFrom: [],
  escalateQuestionsToParent: false,
  toolPolicy: "read_only",
};

export const SIDE_REVIEWER_ROLE: RoleEntry = {
  id: "side_reviewer",
  layer: 1,
  displayName: "Side Reviewer",
  summary: "Blind side reviewer",
  invocation: "cli",
  aiProgram: "agy",
  model: "gemini-4-neon-high",
  canSpawnChildren: false,
  mustDifferVendorFrom: ["liaison"],
  escalateQuestionsToParent: false,
  toolPolicy: "read_only",
};

const AI_PROGRAMS: readonly AiProgramEntry[] = [
  {
    id: "claude_code",
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:claude_code",
    statusReporting: "osc7501",
    modelVendorRules: { claude: "anthropic", gemini: "google" },
  },
  {
    id: "agy",
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:agy",
    statusReporting: "osc7501",
    modelCheckCommand: ["agy", "models"],
    modelVendorRules: { claude: "anthropic", gemini: "google" },
  },
];

export const ROLES: readonly RoleEntry[] = [
  LIAISON_ROLE,
  SIDE_REVIEWER_ROLE,
  {
    id: "researcher",
    layer: 1,
    displayName: "Researcher",
    summary: "Researcher",
    invocation: "cli",
    aiProgram: "claude_code",
    model: "claude-opus-5-5",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
  },
  {
    id: "dispatcher",
    layer: 1,
    displayName: "Dispatcher",
    summary: "Dispatcher",
    invocation: "cli",
    aiProgram: "agy",
    model: "gemini-4-neon-high",
    canSpawnChildren: true,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
  },
  {
    id: "verifier",
    layer: 1,
    displayName: "Verifier",
    summary: "Verifier",
    invocation: "cli",
    aiProgram: "agy",
    model: "gemini-4-neon-high",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "verifier",
  },
  {
    id: "worker",
    layer: 2,
    displayName: "Worker",
    summary: "Worker",
    invocation: "cli",
    aiProgram: "agy",
    model: "gemini-helium-high",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: true,
    toolPolicy: "worker",
  },
];

function fakeTerminal(params: HerdrRunParams): HerdrTerminal {
  return {
    address: "t99",
    parent: null,
    argv: [...params.argv],
    cwd: params.cwd ?? "/tmp",
    state: "live",
    name: params.name ?? null,
    labels: { ...(params.labels ?? {}) },
    created_ms: 0,
    title: params.name ?? "",
    turn: 0,
    reported: true,
    status: { state: "idle", app: "fake" },
  };
}

interface DispatchRecord {
  readonly runs: HerdrRunParams[];
  readonly writes: Array<{ readonly path: string; readonly content: string }>;
  readonly order: string[];
}

function fakeDispatch(terminals: Map<string, HerdrTerminal>, record: DispatchRecord): HerdrDispatchPort {
  return {
    sendToTerminal: ({ terminal }) => {
      const sent = terminals.get(terminal);
      if (sent === undefined) return Promise.reject(new Error(`no terminal ${terminal}`));
      const status = { state: "working", app: "fake" } as const;
      terminals.set(terminal, { ...sent, status, turn: sent.turn + 1 });
      return Promise.resolve({ started: true, status: status.state, turn: sent.turn + 1 });
    },
    killTerminal: ({ terminal }) => {
      const killed = terminals.get(terminal);
      if (killed === undefined) return Promise.reject(new Error(`no terminal ${terminal}`));
      const finished: HerdrTerminal = { ...killed, state: "finished" };
      terminals.set(terminal, finished);
      return Promise.resolve(finished);
    },
    runTerminal: (params) => {
      record.runs.push(params);
      record.order.push("run");
      const terminal = fakeTerminal(params);
      terminals.set(terminal.address, terminal);
      return Promise.resolve(terminal);
    },
    writeFile: (params) => {
      record.writes.push({ path: params.path, content: Buffer.from(params.dataBase64, "base64").toString("utf8") });
      return Promise.resolve({ ok: true, path: params.path, bytes: 0 });
    },
  };
}

interface ClientRecord {
  readonly execs: string[][];
  readonly order: string[];
  readonly modelsStdout: string;
  readonly machines: readonly HerdrMachineView[] | undefined;
  readonly exec: ((argv: readonly string[]) => HerdrExecResult | undefined) | undefined;
}

function fakeClient(terminals: Map<string, HerdrTerminal>, record: ClientRecord): HerdrClientPort {
  const machines = [...(record.machines ?? [])];
  return {
    start: () => Promise.resolve(),
    close: () => Promise.resolve(),
    isConnected: () => true,
    listMachines: () => Promise.resolve(machines),
    listTerminals: () => Promise.resolve({ terminals: [...terminals.values()], hidden_finished: 0, machines }),
    readTerminalScreen: () => Promise.resolve({ text: "", complete: true, how: "plain" }),
    execOnMachine: (params) => {
      record.execs.push([...params.argv]);
      record.order.push(params.argv[0] ?? "exec");
      const made = params.argv[0] === "mktemp" ? `${(params.argv.at(-1) ?? "").replace(/X+$/u, "AbCdEf0123")}\n` : undefined;
      return Promise.resolve(record.exec?.(params.argv) ?? fakeHcExecResult({ stdout: made ?? record.modelsStdout }));
    },
  };
}

export function makeDeps(options: {
  readonly identity?: Identity;
  readonly roles?: readonly RoleEntry[];
  readonly programs?: readonly AiProgramEntry[];
  readonly accountBindings?: readonly AccountBindingEntry[];
  readonly modelsStdout?: string;
  readonly stateDir?: string;
  readonly machines?: readonly HerdrMachineView[];
  readonly exec?: (argv: readonly string[]) => HerdrExecResult | undefined;
} = {}): {
  readonly deps: StartSideTaskDeps;
  readonly runs: HerdrRunParams[];
  readonly writes: Array<{ readonly path: string; readonly content: string }>;
  readonly execs: string[][];
  readonly order: string[];
} {
  const execs: string[][] = [];
  const order: string[] = [];
  const runs: HerdrRunParams[] = [];
  const writes: Array<{ readonly path: string; readonly content: string }> = [];
  const terminals = new Map<string, HerdrTerminal>();
  const modelsStdout = options.modelsStdout ?? "gemini-4-neon-high\nclaude-opus-5-5\n";
  const herdrDispatch = fakeDispatch(terminals, { runs, writes, order });
  const herdrClient = fakeClient(terminals, { execs, order, modelsStdout, machines: options.machines, exec: options.exec });
  const deps = {
    herdrClient,
    logger: createNoopLogger(),
    herdrDispatch,
    boardService: { listMachineStates: () => [] },
    store: { ensureMachineCode: () => LOCAL_MACHINE_CODE },
    callerIdentity: options.identity ?? { kind: "owner" as const },
    roles: options.roles ?? ROLES,
    aiPrograms: options.programs ?? AI_PROGRAMS,
    accountBindings: options.accountBindings ?? [],
    localCoreId: "hub-core-id",
    stateDir: options.stateDir ?? "/tmp/orca-side-test-state",
    nowIso: "2026-12-20T00:00:00.000Z",
  };
  return { deps, runs, writes, execs, order };
}


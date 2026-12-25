import {
  API_PREFIX,
  ProjectIdSchema,
  WorkGroupDocGroupIdSchema,
  type AgentSummary,
  type Identity,
  type PlainTerminalSummary,
  type QuotaAccount,
  type ReportPayload,
  type StartSideTaskOutput,
  type WorkGroupDocGroupId,
  type WorkGroupMemberRecord,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { loadOrchestrationConfig, type LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore, REMOTE, toAddress } from "../testing/work-group-core-test-fixture.ts";
import { SINGLE_VENDOR_MODELS, type FakeDevices } from "../testing/work-group-devices-test-fixture.ts";
import { mountMemoryApp, type MemoryApp } from "../testing/work-group-memory-app-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { LEAD, OWNER, rosterOf } from "../testing/work-group-memory-service-test-fixture.ts";
import { WiringCore } from "../testing/work-group-wiring-core-test-fixture.ts";
import { NOW, quota, quotaServiceOf } from "../testing/work-group-account-test-fixture.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "./work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupResult, type WorkGroupService } from "./work-group-service.ts";

export { SINGLE_VENDOR_MODELS };

export const PRETEST_COMMIT = "1111111111111111111111111111111111111111";
const PRETEST_TREE = "2222222222222222222222222222222222222222";
const PRETEST_BLOB = "3333333333333333333333333333333333333333";
const PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
const LOCAL_API = ["http", "://", "127.0.0.1:47821", API_PREFIX].join("");
const STATE_DIR = "/tmp/orca-same-vendor-switch-state";
const LIAISON_TERMINAL = "m1:t2";
const PLAIN_TERMINAL = "m1:t3";

const AGY_MODELS_TOML = [
  "[ai_programs.agy]",
  'model_check_command = ["agy", "models", "--plain"]',
  "",
].join("\n");

const SINGLE_VENDOR_WORKER_FALLBACK_REMOVAL = [
  "[roles.worker.fallbacks.sonnet_agy]",
  "remove = true",
  "[roles.worker.fallbacks.sonnet_claude_code]",
  "remove = true",
] as const;

export interface SwitchTomlSpec {
  readonly singleVendor?: boolean;
  readonly reviewerMustDiffer?: readonly string[];
  readonly verifierMustDiffer?: readonly string[];
  readonly sideReviewerMustDiffer?: readonly string[];
  readonly workerProgram?: "agy" | "claude_code";
  readonly workerModel?: string;
  readonly workerComplexProgram?: "agy" | "claude_code";
  readonly workerComplexModel?: string;
  readonly reviewerProgram?: "agy" | "claude_code";
  readonly reviewerModel?: string;
  readonly verifierProgram?: "agy" | "claude_code";
  readonly verifierModel?: string;
  readonly liaisonProgram?: "agy" | "claude_code";
  readonly liaisonModel?: string;
  readonly sideReviewerProgram?: "agy" | "claude_code";
  readonly sideReviewerModel?: string;
  readonly reviewNodeChecks?: readonly string[];
  readonly judgeNodeChecks?: readonly string[];
}

function tomlArray(items: readonly string[]): string {
  return `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
}

function roleLines(
  roleId: string,
  program: string | undefined,
  model: string | undefined,
  mustDiffer: readonly string[] | undefined,
): readonly string[] {
  const body: string[] = [];
  if (program !== undefined) body.push(`ai_program = ${JSON.stringify(program)}`);
  if (model !== undefined) body.push(`model = ${JSON.stringify(model)}`);
  if (mustDiffer !== undefined) body.push(`must_differ_vendor_from = ${tomlArray(mustDiffer)}`);
  return body.length > 0 ? [`[roles.${roleId}]`, ...body] : [];
}

function workflowLines(nodeId: string, checks: readonly string[] | undefined): readonly string[] {
  return checks !== undefined ? [`[workflow.${nodeId}]`, `checks = ${tomlArray(checks)}`] : [];
}

export function buildSwitchToml(spec: SwitchTomlSpec): string {
  return [
    ...roleLines("worker", spec.workerProgram, spec.workerModel, undefined),
    ...(spec.singleVendor === true ? SINGLE_VENDOR_WORKER_FALLBACK_REMOVAL : []),
    ...roleLines("worker_complex", spec.workerComplexProgram, spec.workerComplexModel, undefined),
    ...roleLines("reviewer", spec.reviewerProgram, spec.reviewerModel, spec.reviewerMustDiffer),
    ...roleLines("verifier", spec.verifierProgram, spec.verifierModel, spec.verifierMustDiffer),
    ...roleLines("liaison", spec.liaisonProgram, spec.liaisonModel, undefined),
    ...roleLines("side_reviewer", spec.sideReviewerProgram, spec.sideReviewerModel, spec.sideReviewerMustDiffer),
    ...workflowLines("review", spec.reviewNodeChecks),
    ...workflowLines("judge", spec.judgeNodeChecks),
    "",
  ].join("\n");
}

function answerFakePretestsGit(params: RemoteExecParams): HerdrExecResult | null {
  const { argv } = params;
  if (argv[0] !== "git" || argv[1] !== "--no-replace-objects") return null;
  if (argv.includes("rev-parse")) return fakeHcExecResult({ stdout: `${PRETEST_COMMIT}\n` });
  if (argv.includes("cat-file")) return fakeHcExecResult({ stdout: `tree ${PRETEST_TREE}\n\npretest snapshot\n` });
  if (argv.includes("ls-tree")) {
    return fakeHcExecResult({ stdout: `100644 blob ${PRETEST_BLOB}\tsrc/switch.test.ts\0` });
  }
  return null;
}

function answerMissingCliProbe(devices: FakeDevices, params: RemoteExecParams): HerdrExecResult | null {
  const { argv } = params;
  if (argv[0] !== "sh" || argv[1] !== "-c" || !(argv[2] ?? "").includes("command -v")) return null;
  const executable = argv[4];
  const machine = params.onLocalCore === true ? "m1" : params.machineName;
  const models = devices.profile(machine).models;
  if (executable === "claude" && !models.some((model) => model.startsWith("claude-"))) {
    return fakeHcExecResult({ code: 127 });
  }
  if (executable === "codex" && !models.some((model) => model.startsWith("gpt-") || model.startsWith("o"))) {
    return fakeHcExecResult({ code: 127 });
  }
  return null;
}

function wrapHarnessClient(core: FakeWorkGroupCore, devices: FakeDevices, base: HerdrClientPort): HerdrClientPort {
  return {
    ...base,
    execOnMachine: (params) => {
      const answered = answerFakePretestsGit(params) ?? answerMissingCliProbe(devices, params);
      return answered !== null ? Promise.resolve(answered) : base.execOnMachine(params);
    },
    setTerminalLabels: async (params) => {
      await core.setLabels(params.terminal, params.labels);
      const address = toAddress(params.terminal);
      const found = (await base.listTerminals(true)).terminals.find((entry) => entry.address === address);
      if (found === undefined) throw new Error(`fake core has no terminal ${address}`);
      return found;
    },
  };
}

interface VendorSwitchHarnessOptions {
  readonly toml?: string;
  readonly installedModels?: readonly string[];
  readonly accounts?: readonly QuotaAccount[];
  readonly patchTables?: (loaded: LoadedOrchestrationConfig) => LoadedOrchestrationConfig;
}

export interface VendorSwitchHarness {
  readonly core: FakeWorkGroupCore;
  readonly wiring: WiringCore;
  readonly service: WorkGroupService;
  readonly plainTerminalId: string;
  readonly setLiveToml: (
    toml: string,
    patchTables?: (loaded: LoadedOrchestrationConfig) => LoadedOrchestrationConfig,
  ) => Promise<LoadedOrchestrationConfig>;
  readonly setInstalledModels: (models: readonly string[]) => void;
  readonly startGroup: (issueNumber?: number, issueQueue?: readonly number[]) => Promise<WorkGroupDocGroupId>;
  readonly spawnHttp: (groupId: string, body: Readonly<Record<string, unknown>>) => ReturnType<MemoryApp["send"]>;
  readonly startSide: (body: {
    readonly role: "side_reviewer";
    readonly purpose: string;
    readonly prompt: string;
    readonly model?: string;
  }) => Promise<WorkGroupResult<StartSideTaskOutput>>;
  readonly reportDone: (groupId: WorkGroupDocGroupId, seq: number, issueNumber: number) => Promise<void>;
  readonly roster: (groupId: string) => WorkGroupRosterDoc;
  readonly latestMember: (groupId: string, role: string) => WorkGroupMemberRecord | undefined;
  readonly terminalByAddress: (address: string) => Promise<HerdrTerminal | undefined>;
  readonly boardAgent: (terminalId: string) => AgentSummary | undefined;
  readonly boardPlainTerminal: (terminalId: string) => PlainTerminalSummary | undefined;
  readonly stagedRoleTextSince: (writeOffset: number) => string;
  readonly activeSlotHolders: () => Promise<readonly string[]>;
  readonly close: () => Promise<void>;
}

const activeHarnesses: VendorSwitchHarness[] = [];

export async function closeVendorSwitchHarnesses(): Promise<void> {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()?.close();
  }
}

async function loadPatchedConfig(
  toml: string,
  patchTables?: (loaded: LoadedOrchestrationConfig) => LoadedOrchestrationConfig,
): Promise<LoadedOrchestrationConfig> {
  const loaded = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS_TOML}${toml}\n` });
  return patchTables !== undefined ? patchTables(loaded) : loaded;
}

async function addPlainShellTerminal(core: FakeWorkGroupCore): Promise<void> {
  await core.addTerminal(PLAIN_TERMINAL, { "orca.name": "plain-review-shell" });
  const listed = await core.client.listTerminals(true);
  const plain = listed.terminals.find((entry) => entry.address === "t3");
  if (plain === undefined) throw new Error("missing plain terminal t3");
  Object.assign(plain, {
    argv: ["bash"],
    reported: false,
    turn: 0,
    status: null,
    foreground: { pid: process.pid, name: "bash", argv: ["bash"], cwd: plain.cwd },
  });
}

export async function startVendorSwitchHarness(
  options: VendorSwitchHarnessOptions = {},
): Promise<VendorSwitchHarness> {
  const core = new FakeWorkGroupCore("/work");
  await core.addTerminal(LEAD);
  await core.addTerminal(LIAISON_TERMINAL, { "orca.role": "liaison", "orca.name": "liaison-main" });
  await addPlainShellTerminal(core);

  const wiring = new WiringCore(core);
  if (options.installedModels !== undefined) {
    for (const machine of ["m1", REMOTE]) {
      wiring.spawn.devices.profile(machine).models = options.installedModels;
    }
  }
  const client = wrapHarnessClient(core, wiring.spawn.devices, wiring.client);
  const logger: ServerLogger = createNoopLogger();
  let current = await loadPatchedConfig(options.toml ?? "", options.patchTables);
  let observer: HerdrActivityObserver | null = null;
  const board = createMemoryBoard(wrapHerdrClientWithObserver(client, () => observer), logger);
  const nowMs = NOW;
  const service = createWorkGroupService({
    herdrClient: client,
    herdrDispatch: wiring.dispatch,
    boardService: board.boardService,
    store: board.store,
    authService: board.authService,
    logger,
    now: () => new Date(nowMs),
    configVersion: current.version,
    roles: current.roles,
    aiPrograms: current.aiPrograms,
    workflow: current.workflow,
    accountBindings: current.accountBindings,
    supervisorLimits: current.limits,
    getOrchestration: () => current,
    getApiBaseUrl: () => LOCAL_API,
    allowInsecureRemoteSpawnUrl: true,
    stateDir: STATE_DIR,
    ...(options.accounts !== undefined ? { quotaService: quotaServiceOf(quota({ agy: options.accounts })) } : {}),
  });
  observer = {
    onSnapshot: (snapshot) => service.handleHerdrSnapshot(snapshot),
    onEvent: (event) => service.handleHerdrFactEvent(event),
  };
  const app = mountMemoryApp({
    boardService: board.boardService,
    logger,
    authService: board.authService,
    service,
    ownerToken: board.ownerToken,
  });
  await board.boardService.start();

  let closed = false;
  const liaisonIdentity: Identity = {
    kind: "role",
    role: "liaison",
    machineCode: "m1",
    projectId: PROJECT,
    workGroupId: null,
    issueNumber: null,
  };

  const harness: VendorSwitchHarness = {
    core,
    wiring,
    service,
    plainTerminalId: PLAIN_TERMINAL,
    setLiveToml: async (toml, patchTables) => {
      current = await loadPatchedConfig(toml, patchTables);
      return current;
    },
    setInstalledModels: (models) => {
      for (const machine of ["m1", REMOTE]) {
        wiring.spawn.devices.profile(machine).models = models;
      }
    },
    startGroup: async (issueNumber = 101, issueQueue) => {
      const started = await service.startWorkGroup(OWNER, {
        projectId: PROJECT,
        issueNumber,
        leadTerminalId: LEAD,
        ...(issueQueue !== undefined ? { issueQueue: [...issueQueue] } : {}),
      });
      if (!started.ok) throw new Error(`startWorkGroup failed: ${JSON.stringify(started)}`);
      return started.output.groupId;
    },
    spawnHttp: (groupId, body) => app.send("POST", `/work-groups/${groupId}/spawn`, body),
    startSide: (body) =>
      service.startSideTask(liaisonIdentity, {
        role: body.role,
        purpose: body.purpose,
        prompt: body.prompt,
        ...(body.model !== undefined ? { model: body.model } : {}),
      }),
    reportDone: async (groupId, seq, issueNumber) => {
      const payload: ReportPayload = {
        kind: "done",
        issueNumber,
        summary: `completed #${String(issueNumber)}`,
        links: [`https://example.com/org/repo/pull/${String(issueNumber)}`],
        evidence: `checks green for #${String(issueNumber)}`,
      };
      const reported = await service.reportWorkGroup(OWNER, { groupId, from: LEAD, seq, report: payload });
      if (!reported.ok) throw new Error(`reportWorkGroup failed: ${JSON.stringify(reported)}`);
    },
    roster: (groupId) => rosterOf(core, WorkGroupDocGroupIdSchema.parse(groupId)),
    latestMember: (groupId, role) =>
      rosterOf(core, WorkGroupDocGroupIdSchema.parse(groupId)).members.filter((m) => m.role === role).at(-1),
    terminalByAddress: async (address) => {
      const listed = await core.client.listTerminals(true);
      return listed.terminals.find((entry) => entry.address === address);
    },
    boardAgent: (terminalId) =>
      board.boardService
        .listAgents(OWNER)
        .projects.flatMap((project) => project.agents)
        .find((agent) => agent.terminalId === terminalId),
    boardPlainTerminal: (terminalId) =>
      board.boardService
        .listAgents(OWNER)
        .projects.flatMap((project) => project.terminals ?? [])
        .find((terminal) => terminal.id === terminalId),
    stagedRoleTextSince: (writeOffset) =>
      wiring.spawn.writes
        .slice(writeOffset)
        .filter((entry) => entry.path.endsWith(".md"))
        .map((entry) => entry.data.toString("utf8"))
        .join("\n"),
    activeSlotHolders: async () => {
      const listed = await service.listSlots(OWNER);
      if (!listed.ok) throw new Error(`listSlots failed: ${JSON.stringify(listed)}`);
      return listed.output.slots.flatMap((slot) => [...slot.holders, ...slot.queue].map((entry) => entry.holder));
    },
    close: async () => {
      if (closed) return;
      closed = true;
      service.close();
      core.detach();
      await board.close();
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

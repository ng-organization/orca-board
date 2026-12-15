import { describe, expect, it } from "vitest";
import {
  AGENT_NOT_FOUND_ERROR,
  AGENT_PROVIDERS,
  AI_HINT_CODES,
  AI_HINT_I18N_KEYS,
  AgentSummarySchema,
  ApiErrorSchema,
  COMMON_ERRORS,
  ERROR_CODES,
  ERROR_MESSAGE_I18N_KEYS,
  INVALID_ONE_TIME_CODE_ERROR,
  IdentitySchema,
  ListAgentsOutputSchema,
  MarkAgentReadInputSchema,
  MarkAgentReadOutputSchema,
  ProjectGroupSchema,
  WAITING_KINDS,
  deriveLocalProjectId,
  deriveRemoteProjectId,
} from "../index.ts";

const TS = "2026-12-06T12:00:00Z";
const REMOTE_PROJECT_ID =
  deriveRemoteProjectId("https://github.com/ng-technology-llc/orca-board.git") ??
  "";
const OTHER_REMOTE_PROJECT_ID =
  deriveRemoteProjectId("https://gitlab.com/team/sub/other.git") ?? "";
const LOCAL_M1_PROJECT_ID = deriveLocalProjectId("m1", "/tmp/scratch");
const LOCAL_M2_PROJECT_ID = deriveLocalProjectId("m2", "/tmp/scratch");

function makeWorkingAgent(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: "m1:t3",
    terminalId: "m1:t3",
    machineCode: "m1",
    machineLabel: null,
    projectId: REMOTE_PROJECT_ID,
    name: "worker-1",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: TS,
    activity: "running tests",
    turnSeq: 2,
    ...overrides,
  };
}

function buildWaitingAgents(): readonly unknown[] {
  return WAITING_KINDS.map((kind, idx) => ({
    id: `m1:wait-${String(idx)}`,
    terminalId: `m1:term-w-${String(idx)}`,
    machineCode: "m1",
    machineLabel: null,
    projectId: REMOTE_PROJECT_ID,
    name: `wait-${kind}`,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: AGENT_PROVIDERS[idx % AGENT_PROVIDERS.length],
    status: "waiting",
    waitingKind: kind,
    statusSince: TS,
    activity: null,
    turnSeq: 0,
  }));
}

function buildMultiMachineListPayload(): unknown {
  const remoteAgent = makeWorkingAgent({
    id: "m2:t3",
    terminalId: "m2:t3",
    machineCode: "m2",
    machineLabel: "studio-box",
    name: "remote-worker",
  });
  return {
    serverTime: TS,
    latestSeq: 12,
    projects: [
      {
        kind: "remote_repo",
        id: REMOTE_PROJECT_ID,
        machineCode: null,
        name: "orca-board",
        agents: [
          ...buildWaitingAgents(),
          makeWorkingAgent({ status: "new_reply" }),
          remoteAgent,
          makeWorkingAgent({ id: "m1:t4", terminalId: "m1:t4", status: "error", activity: null }),
          makeWorkingAgent({ id: "m1:t5", terminalId: "m1:t5", status: "idle" }),
          makeWorkingAgent({ id: "m1:t6", terminalId: "m1:t6", status: "unreported" }),
        ],
      },
      {
        kind: "local",
        id: LOCAL_M1_PROJECT_ID,
        machineCode: "m1",
        name: "scratch",
        agents: [makeWorkingAgent({ id: "m1:t7", terminalId: "m1:t7", projectId: LOCAL_M1_PROJECT_ID })],
      },
      {
        kind: "local",
        id: LOCAL_M2_PROJECT_ID,
        machineCode: "m2",
        name: "scratch",
        agents: [
          makeWorkingAgent({
            id: "m2:t7",
            terminalId: "m2:t7",
            machineCode: "m2",
            machineLabel: "studio-box",
            projectId: LOCAL_M2_PROJECT_ID,
          }),
        ],
      },
    ],
  };
}

const INVALID_PROJECT_GROUPS: readonly unknown[] = [
  { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "empty", agents: [] },
  { kind: "local", id: LOCAL_M1_PROJECT_ID, machineCode: "m1", name: "empty", agents: [] },
  { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: "m1", name: "bad-mc", agents: [makeWorkingAgent()] },
  { kind: "local", id: LOCAL_M1_PROJECT_ID, machineCode: null, name: "bad-mc", agents: [makeWorkingAgent({ projectId: LOCAL_M1_PROJECT_ID })] },
  { kind: "local", id: LOCAL_M1_PROJECT_ID, machineCode: "m2", name: "mismatch", agents: [makeWorkingAgent({ id: "m2:t1", terminalId: "m2:t1", machineCode: "m2", projectId: LOCAL_M1_PROJECT_ID })] },
  { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "wrong-agent-proj", agents: [makeWorkingAgent({ projectId: OTHER_REMOTE_PROJECT_ID })] },
  { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "dup-agents", agents: [makeWorkingAgent(), makeWorkingAgent()] },
];

describe("agents.list output schema", () => {
  it("groups multi-machine remote_repo agents together and keeps local projects separate", () => {
    expect(ListAgentsOutputSchema.safeParse(buildMultiMachineListPayload()).success).toBe(true);
  });

  it("rejects empty project groups, wrong-group agents, duplicate projects, and bad fields", () => {
    const badAgents = [
      makeWorkingAgent({ status: "waiting", waitingKind: null }),
      makeWorkingAgent({ status: "working", waitingKind: "approval" }),
      makeWorkingAgent({ activity: "" }),
      makeWorkingAgent({ machineLabel: "" }),
      makeWorkingAgent({ id: "m2:t3" }),
      makeWorkingAgent({ terminalId: "m2:t3" }),
      makeWorkingAgent({ projectId: LOCAL_M2_PROJECT_ID }),
    ];
    for (const bad of badAgents) {
      expect(AgentSummarySchema.safeParse(bad).success).toBe(false);
    }
    for (const bad of INVALID_PROJECT_GROUPS) {
      expect(ProjectGroupSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      ListAgentsOutputSchema.safeParse({
        serverTime: TS,
        latestSeq: 1,
        projects: [
          { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "a", agents: [makeWorkingAgent()] },
          { kind: "remote_repo", id: REMOTE_PROJECT_ID, machineCode: null, name: "b", agents: [makeWorkingAgent({ id: "m2:t3", terminalId: "m2:t3", machineCode: "m2" })] },
        ],
      }).success,
    ).toBe(false);
  });
});

const VALID_IDENTITIES: readonly unknown[] = [
  { kind: "owner" },
  {
    kind: "role",
    role: "liaison",
    machineCode: "m1",
    projectId: REMOTE_PROJECT_ID,
    workGroupId: null,
    issueNumber: null,
  },
  {
    kind: "role",
    role: "worker",
    machineCode: "m2",
    projectId: REMOTE_PROJECT_ID,
    workGroupId: "m1:wg-1",
    issueNumber: 54,
  },
  { kind: "standalone_agent", machineCode: "m2", agentId: "m2:t9" },
];

const INVALID_IDENTITIES: readonly unknown[] = [
  {
    kind: "role",
    role: "liaison",
    machineCode: "m1",
    projectId: REMOTE_PROJECT_ID,
    workGroupId: "m1:wg-1",
    issueNumber: 1,
  },
  {
    kind: "role",
    role: "worker",
    machineCode: "m1",
    projectId: REMOTE_PROJECT_ID,
    workGroupId: null,
    issueNumber: null,
  },
  {
    kind: "role",
    role: "worker",
    machineCode: "m1",
    projectId: LOCAL_M1_PROJECT_ID,
    workGroupId: "m2:wg-1",
    issueNumber: 54,
  },
];

describe("markRead and Identity schemas", () => {
  it("accepts markRead, liaison, and cross-machine work groups", () => {
    expect(MarkAgentReadInputSchema.safeParse({ agentId: "m2:t3", upToTurn: 4 }).success).toBe(true);
    expect(
      MarkAgentReadOutputSchema.safeParse({
        agentId: "m2:t3",
        readUpToTurn: 4,
        status: "idle",
        changed: true,
      }).success,
    ).toBe(true);
    for (const id of VALID_IDENTITIES) {
      expect(IdentitySchema.safeParse(id).success).toBe(true);
    }
  });

  it("rejects invalid liaison/worker fields and local cross-machine work groups", () => {
    for (const id of INVALID_IDENTITIES) {
      expect(IdentitySchema.safeParse(id).success).toBe(false);
    }
  });
});

describe("unified 4-field error schemas and i18n key maps", () => {
  it("validates ApiError payloads, per-code error data, and #47 i18n literal key maps", () => {
    expect(
      ApiErrorSchema.safeParse({
        code: "AGENT_NOT_FOUND",
        params: { agentId: "m2:t3" },
        retryable: false,
        aiHint: "verify_agent_id",
      }).success,
    ).toBe(true);
    expect(
      COMMON_ERRORS.CONTRACT_VERSION_MISMATCH.data.safeParse({
        params: { clientVersion: "v1-old", serverVersion: "v1-new" },
        retryable: false,
        aiHint: "restart_cli",
      }).success,
    ).toBe(true);
    expect(
      AGENT_NOT_FOUND_ERROR.AGENT_NOT_FOUND.data.safeParse({
        params: { agentId: "m2:t3" },
        retryable: false,
        aiHint: "verify_agent_id",
      }).success,
    ).toBe(true);
    expect(
      INVALID_ONE_TIME_CODE_ERROR.INVALID_ONE_TIME_CODE.data.safeParse({
        params: {},
        retryable: true,
        aiHint: "refresh_one_time_code",
      }).success,
    ).toBe(false);

    for (const code of ERROR_CODES) {
      expect(ERROR_MESSAGE_I18N_KEYS[code]).toBe(
        `errors.message.${code.toLowerCase()}`,
      );
    }
    for (const hint of AI_HINT_CODES) {
      expect(AI_HINT_I18N_KEYS[hint]).toBe(`errors.hint.${hint}`);
    }
  });
});

// Shared by the alert tests: fake clock, fake AIs / project snapshots, and a rule engine wired to in-memory sinks.
import {
  AgentSummarySchema,
  AlertTriggeredEventSchema,
  ProjectGroupSchema,
  ProjectSummarySchema,
  type AgentProvider,
  type AgentSummary,
  type ProjectGroup,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, beforeEach, vi } from "vitest";
import type { AlertTriggeredDraft } from "./alert-payload-builder.ts";
import {
  createAlertRuleEngine,
  type AlertPresenceReader,
  type AlertRuleEngine,
  type AlertRuleEngineOptions,
} from "./alert-rule-engine.ts";

const T0 = Date.parse("2026-12-20T08:00:00.000Z");

/** Run every test of the calling file (or describe block) on a fake clock starting at T0. */
export function setupAlertClock(): void {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
}

/** Advance the fake clock to T0 + offsetMs, running due timers and the promises they start. */
export async function advanceTo(offsetMs: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(T0 + offsetMs - Date.now());
}

export const PROJECT_ORCA: ProjectSummary = ProjectSummarySchema.parse({
  kind: "remote_repo", id: `repo:${"a1".repeat(12)}`, machineCode: null, name: "orca-board",
});
export const PROJECT_TODO: ProjectSummary = ProjectSummarySchema.parse({
  kind: "remote_repo", id: `repo:${"b2".repeat(12)}`, machineCode: null, name: "todo-hub",
});

export type AgentState =
  | "waiting:approval" | "waiting:answer" | "waiting:login"
  | "working" | "new_reply" | "error" | "idle" | "unreported";

interface AgentEntry {
  readonly project: ProjectSummary;
  readonly agent: AgentSummary;
}

interface AgentOptions {
  readonly project?: ProjectSummary;
  readonly name?: string;
  readonly provider?: AgentProvider;
  readonly turnSeq?: number;
  readonly activity?: string;
  /** Remote machine currently unreachable (agent id must not be on m1). */
  readonly unreachable?: boolean;
}

/** One AI in the given state, in the shape of an agent_upserted event. */
export function agentEntry(agentId: string, state: AgentState, options: AgentOptions = {}): AgentEntry {
  const project = options.project ?? PROJECT_ORCA;
  const waiting = state.startsWith("waiting:");
  const agent = AgentSummarySchema.parse({
    id: agentId,
    terminalId: agentId,
    machineCode: agentId.slice(0, agentId.indexOf(":")),
    machineLabel: null,
    projectId: project.id,
    name: options.name ?? `agent-${agentId.slice(agentId.indexOf(":") + 1)}`,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: options.provider ?? "claude_code",
    statusSince: new Date().toISOString(),
    activity: options.activity ?? null,
    turnSeq: options.turnSeq ?? 1,
    status: waiting ? "waiting" : state,
    waitingKind: waiting ? state.slice("waiting:".length) : null,
    ...(options.unreachable === true ? { machineReachable: false } : {}),
  });
  return { project, agent };
}

/** Group AIs by project, in the shape of a board snapshot. */
export function snapshotOf(entries: readonly AgentEntry[]): ProjectGroup[] {
  const byProject = new Map<string, { readonly project: ProjectSummary; readonly agents: AgentSummary[] }>();
  for (const entry of entries) {
    const group = byProject.get(entry.project.id) ?? { project: entry.project, agents: [] };
    group.agents.push(entry.agent);
    byProject.set(entry.project.id, group);
  }
  return [...byProject.values()].map(({ project, agents }) => ProjectGroupSchema.parse({ ...project, agents }));
}

/** What the engine publishes: the strict contract event before seq / serverTime are stamped. */
const AlertDraftSchema = AlertTriggeredEventSchema.omit({ seq: true, serverTime: true });

const NEVER_SUPPRESSED: AlertPresenceReader = {
  getSuppressionState: () => ({ pushSuppressed: false, suppressUntilMs: null }),
};

interface StartEngineOptions extends Partial<Omit<AlertRuleEngineOptions, "emitSseAlert" | "sendWebPush">> {
  /** AIs in the first snapshot; leave out to send the first snapshot from the test. */
  readonly baseline?: readonly AgentEntry[];
}

interface EngineHarness {
  readonly engine: AlertRuleEngine;
  /** Every alert handed to the SSE side, checked against the contract. */
  readonly alerts: () => AlertTriggeredDraft[];
  /** The tag of every Web Push dispatch. */
  readonly pushTags: () => string[];
}

/** A real engine with in-memory sinks; pushes are never suppressed unless a presenceTracker is given. */
export function startEngine({ baseline, ...options }: StartEngineOptions = {}): EngineHarness {
  const sse: AlertTriggeredDraft[] = [];
  const pushes: AlertTriggeredDraft[] = [];
  const engine = createAlertRuleEngine({
    presenceTracker: NEVER_SUPPRESSED,
    ...options,
    emitSseAlert: (event) => sse.push(event),
    sendWebPush: (event) => pushes.push(event),
  });
  if (baseline !== undefined) engine.onSnapshot(snapshotOf(baseline));
  return {
    engine,
    alerts: () => sse.map((event) => AlertDraftSchema.parse(event)),
    pushTags: () => pushes.map((event) => event.tag),
  };
}

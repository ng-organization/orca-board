// #1002 验收测试共用：按约定的路径和导出名在运行时加载待实现的三个模块，造假的 AI / 项目数据，装假时钟。
// 约定的模块路径、导出名与入参写在 alert-rule-engine-1002.test.ts 开头；本文件不是被测代码。
import {
  AgentSummarySchema,
  AlertTriggeredEventSchema,
  AlertUnreadCountsSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  ProjectGroupSchema,
  ProjectSummarySchema,
  type AgentSummary,
  type AlertUnreadCounts,
  type ProjectGroup,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { z } from "zod";

const MODULE_PATHS = {
  presence: "./alert-presence-tracker.ts",
  engine: "./alert-rule-engine.ts",
  payload: "./alert-payload-builder.ts",
} as const;
type ModuleKey = keyof typeof MODULE_PATHS;
type LooseFn = (...args: unknown[]) => Promise<unknown>;

const loadedModules = new Map<ModuleKey, unknown>();

async function preloadModule(key: ModuleKey): Promise<void> {
  const path = MODULE_PATHS[key];
  try {
    const mod: unknown = await import(path);
    loadedModules.set(key, mod);
  } catch (err: unknown) {
    throw new Error(`#1002 pending: apps/server/src/service/${path.slice(2)} failed to load: ${String(err)}`, { cause: err });
  }
}

function pickFunction(target: unknown, name: string, where: string): LooseFn {
  const fn: unknown = typeof target === "object" && target !== null ? Reflect.get(target, name) : undefined;
  if (typeof fn !== "function") throw new Error(`#1002 pending: ${where} does not provide ${name}()`);
  return async (...args) => {
    const out: unknown = await Promise.resolve(Reflect.apply(fn, target, args));
    return out;
  };
}

function loadedExport(key: ModuleKey, name: string): LooseFn {
  if (!loadedModules.has(key)) throw new Error(`#1002 pending: ${MODULE_PATHS[key]} was not preloaded`);
  return pickFunction(loadedModules.get(key), name, MODULE_PATHS[key]);
}

/** All tests run on a fake clock starting at T0; modules load before the fake clock is installed. */
export const T0 = Date.parse("2026-12-20T08:00:00.000Z");

export function setupAlertTest(...keys: readonly ModuleKey[]): void {
  beforeAll(async () => {
    for (const key of keys) await preloadModule(key);
  });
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
  readonly turnSeq?: number;
  readonly activity?: string;
  /** Remote machine currently unreachable (agent id must not be on m1). */
  readonly unreachable?: boolean;
}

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
    provider: "claude_code",
    statusSince: new Date().toISOString(),
    activity: options.activity ?? null,
    turnSeq: options.turnSeq ?? 1,
    status: waiting ? "waiting" : state,
    waitingKind: waiting ? state.slice("waiting:".length) : null,
    ...(options.unreachable === true ? { machineReachable: false } : {}),
  });
  return { project, agent };
}

function snapshotGroups(entries: readonly AgentEntry[]): ProjectGroup[] {
  const byProject = new Map<string, { readonly project: ProjectSummary; readonly agents: AgentSummary[] }>();
  for (const entry of entries) {
    const group = byProject.get(entry.project.id) ?? { project: entry.project, agents: [] };
    group.agents.push(entry.agent);
    byProject.set(entry.project.id, group);
  }
  return [...byProject.values()].map(({ project, agents }) => ProjectGroupSchema.parse({ ...project, agents }));
}

/** Engine output as published on SSE: the contract event without seq / serverTime (either may be present). */
export const AlertDraftSchema = AlertTriggeredEventSchema.omit({ seq: true, serverTime: true }).extend({
  seq: EventSeqSchema.optional(),
  serverTime: IsoTimestampSchema.optional(),
});
export type AlertDraft = z.infer<typeof AlertDraftSchema>;

const SuppressionStateSchema = z.looseObject({
  pushSuppressed: z.boolean(),
  suppressUntilMs: z.number().nullable(),
});
type SuppressionState = z.infer<typeof SuppressionStateSchema>;

interface PresenceHarness {
  /** The real tracker object, to hand to createAlertRuleEngine. */
  readonly tracker: unknown;
  readonly report: (deviceId: string, visible: boolean, nowMs: number) => Promise<void>;
  readonly clear: (deviceId: string) => Promise<void>;
  readonly state: (nowMs: number) => Promise<SuppressionState>;
}

export async function createPresence(): Promise<PresenceHarness> {
  const tracker = await loadedExport("presence", "createAlertPresenceTracker")();
  const where = "createAlertPresenceTracker()";
  return {
    tracker,
    report: async (deviceId, visible, nowMs) => {
      await pickFunction(tracker, "reportPresence", where)({ deviceId, visible, nowMs });
    },
    clear: async (deviceId) => {
      await pickFunction(tracker, "clearDevice", where)(deviceId);
    },
    state: async (nowMs) => SuppressionStateSchema.parse(await pickFunction(tracker, "getSuppressionState", where)(nowMs)),
  };
}

interface EngineHarness {
  readonly upsert: (entry: AgentEntry) => Promise<void>;
  readonly remove: (agentId: string) => Promise<void>;
  readonly markRead: (agentId: string) => Promise<void>;
  /** Every alert handed to the SSE side, checked against the contract. */
  readonly alerts: () => AlertDraft[];
  /** The tag of every Web Push dispatch. */
  readonly pushTags: () => string[];
}

const NEVER_SUPPRESSED = {
  getSuppressionState: (): SuppressionState => ({ pushSuppressed: false, suppressUntilMs: null }),
};
const TaggedSchema = z.looseObject({ tag: z.string().min(1) });

export async function startEngine(
  options: { readonly baseline?: readonly AgentEntry[]; readonly presenceTracker?: unknown } = {},
): Promise<EngineHarness> {
  const sse: unknown[] = [];
  const pushes: unknown[] = [];
  const engine = await loadedExport("engine", "createAlertRuleEngine")({
    presenceTracker: options.presenceTracker ?? NEVER_SUPPRESSED,
    emitSseAlert: (event: unknown) => { sse.push(event); },
    sendWebPush: (event: unknown) => { pushes.push(event); },
  });
  const where = "createAlertRuleEngine()";
  await pickFunction(engine, "onSnapshot", where)(snapshotGroups(options.baseline ?? []));
  return {
    upsert: async (entry) => { await pickFunction(engine, "onAgentUpserted", where)(entry); },
    remove: async (agentId) => { await pickFunction(engine, "onAgentRemoved", where)(agentId); },
    markRead: async (agentId) => { await pickFunction(engine, "onAgentMarkedRead", where)(agentId); },
    alerts: () => sse.map((event) => AlertDraftSchema.parse(event)),
    pushTags: () => pushes.map((sent) => TaggedSchema.parse(sent).tag),
  };
}

const PushPayloadSchema = z.looseObject({
  title: z.string().nullish(),
  body: z.string().min(1),
  tag: z.string().min(1),
  url: z.string().min(1),
  unreadCounts: AlertUnreadCountsSchema,
});

interface PushPayloadView {
  readonly tag: string;
  readonly unreadCounts: AlertUnreadCounts;
  /** title + body, the visible wording. */
  readonly text: string;
  /** url after decodeURIComponent. */
  readonly url: string;
  /** The whole payload serialized, for "must not contain" checks. */
  readonly json: string;
}

type PrivateTextFilter = (text: string, field: string) => string | Promise<string>;

export async function buildPayload(event: AlertDraft, filterPrivateText?: PrivateTextFilter): Promise<PushPayloadView> {
  const build = loadedExport("payload", "buildAlertPushPayload");
  const raw = filterPrivateText === undefined ? await build(event) : await build(event, { filterPrivateText });
  const payload = PushPayloadSchema.parse(raw);
  return {
    tag: payload.tag,
    unreadCounts: payload.unreadCounts,
    text: [payload.title ?? "", payload.body].join(" "),
    url: decodeURIComponent(payload.url),
    json: JSON.stringify(raw),
  };
}

export async function unreadCountsOf(agents: readonly AgentSummary[]): Promise<AlertUnreadCounts> {
  return AlertUnreadCountsSchema.parse(await loadedExport("payload", "computeAlertUnreadCounts")(agents));
}

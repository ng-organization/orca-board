import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentIdSchema, MachineCodeSchema, ProjectGroupSchema, RemoteRepoProjectIdSchema,
  Segment5BoardEventSchema, TerminalIdSchema, parseJson, shouldApplySegment5BoardEvent,
  type AgentId, type AgentSummary, type PlainTerminalSummary, type ProjectGroup,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createSqliteStore, type DurableBoardEvent, type DurableBoardEventDraft, type StoragePort,
} from "../adapters/sqlite-store.ts";
import { createBoardEventBus, type BoardEventBus } from "./event-bus.ts";

// #384: a board reconnects with the seq it saw before the service was
// upgraded/restarted, and board_events still holds records written in an
// older format. Old-format rows are made the way main writes rows
// (bus.publishDurable -> board_events), then the stored payload_json is edited
// while the service is stopped, and the service is started again on the same
// database (the upgrade restart).

const EVENT_TIME = "2026-12-06T10:00:00.000Z";
const NOW_ISO = "2026-12-06T10:05:00.000Z";
const M1 = MachineCodeSchema.parse("m1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const PROJECT = { kind: "remote_repo" as const, id: PROJECT_ID, machineCode: null, name: "demo" };

function scopedId(n: number): string {
  return `m1:t${String(n)}`;
}

function agentSummary(n: number, status: "working" | "idle"): AgentSummary {
  return {
    id: AgentIdSchema.parse(scopedId(n)), terminalId: TerminalIdSchema.parse(scopedId(n)),
    machineCode: M1, machineLabel: null, projectId: PROJECT_ID, name: `worker-${String(n)}`,
    parentTerminalId: n === 1 ? null : TerminalIdSchema.parse(scopedId(1)),
    roleLabel: n === 1 ? null : "fixer", groupLabel: n === 1 ? null : "team-a",
    provider: "claude_code", status, waitingKind: null, statusSince: EVENT_TIME,
    activity: null, turnSeq: 1,
  };
}

function terminalSummary(n: number): PlainTerminalSummary {
  return {
    id: TerminalIdSchema.parse(scopedId(n)), machineCode: M1, machineLabel: null,
    projectId: PROJECT_ID, name: `shell-${String(n)}`,
    parentTerminalId: TerminalIdSchema.parse(scopedId(1)), roleLabel: "helper", groupLabel: null,
    title: null, command: null, startedAt: EVENT_TIME,
  };
}

function agentUpserted(n: number, status: "working" | "idle"): DurableBoardEventDraft {
  return { kind: "agent_upserted", serverTime: EVENT_TIME, project: PROJECT, agent: agentSummary(n, status) };
}

function terminalUpserted(n: number): DurableBoardEventDraft {
  return { kind: "terminal_upserted", serverTime: EVENT_TIME, project: PROJECT, terminal: terminalSummary(n) };
}

function agentRemoved(n: number): DurableBoardEventDraft {
  const agentId = AgentIdSchema.parse(scopedId(n));
  return { kind: "agent_removed", serverTime: EVENT_TIME, agentId, projectId: PROJECT_ID };
}

function terminalRemoved(n: number): DurableBoardEventDraft {
  const terminalId = TerminalIdSchema.parse(scopedId(n));
  return { kind: "terminal_removed", serverTime: EVENT_TIME, terminalId, projectId: PROJECT_ID };
}

// What the service currently holds in memory when the board reconnects in the
// stale-replay scenario below (current format, consistent with the contract).
const CURRENT_PROJECTS: readonly ProjectGroup[] = [
  ProjectGroupSchema.parse({
    ...PROJECT,
    agents: [agentSummary(1, "idle"), agentSummary(2, "working")],
    terminals: [terminalSummary(3)],
  }),
];
const LIVE_ACTIVITIES = new Map<AgentId, string | null>([
  [AgentIdSchema.parse(scopedId(2)), "Running tests"],
]);
const SNAPSHOT_SOURCE = {
  getSnapshotProjects: (): readonly ProjectGroup[] => CURRENT_PROJECTS,
  getLiveAgents: () => [...LIVE_ACTIVITIES].map(([id, activity]) => ({ id, activity })),
};

interface DbPaths { readonly dbFile: string; readonly backupsDir: string }
interface RunningService { readonly store: StoragePort; readonly bus: BoardEventBus }

const tempDirs: string[] = [];
const runningServices = new Set<RunningService>();

afterEach(() => {
  for (const service of runningServices) {
    stopService(service);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeDbPaths(): DbPaths {
  const dir = mkdtempSync(join(tmpdir(), "orca-replay-stale-"));
  tempDirs.push(dir);
  return { dbFile: join(dir, "orca-board.sqlite"), backupsDir: join(dir, "backups") };
}

function startService(paths: DbPaths): RunningService {
  const store = createSqliteStore({ dbFile: paths.dbFile, backupsDir: paths.backupsDir });
  const now = (): Date => new Date(NOW_ISO);
  const bus = createBoardEventBus({ store, retentionMaxEvents: 5000, retentionMaxHours: 24, now });
  const service = { store, bus };
  runningServices.add(service);
  return service;
}

function stopService(service: RunningService): void {
  service.bus.closeAllSubscribers();
  service.store.close();
  runningServices.delete(service);
}

type StoredJson = Readonly<Record<string, unknown>>;
const StoredJsonSchema = z.record(z.string(), z.unknown());
const PayloadRowSchema = z.object({ payload_json: z.string() });

/** Edits one stored board_events row in place (service must be stopped). */
function rewriteStoredEvent(
  paths: DbPaths,
  seq: number,
  edit: (payload: StoredJson) => StoredJson,
): void {
  const db = new DatabaseSync(paths.dbFile);
  try {
    const row = PayloadRowSchema.parse(
      db.prepare("SELECT payload_json FROM board_events WHERE seq = ?").get(seq),
    );
    const edited = edit(parseJson(row.payload_json, StoredJsonSchema));
    const kind = z.string().parse(edited["kind"]);
    const res = db
      .prepare("UPDATE board_events SET kind = ?, payload_json = ? WHERE seq = ?")
      .run(kind, JSON.stringify(edited), seq);
    expect(Number(res.changes)).toBe(1);
  } finally {
    db.close();
  }
}

function withoutKeys(obj: StoredJson, keys: readonly string[]): StoredJson {
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key)));
}

function editSummary(
  key: "agent" | "terminal",
  edit: (summary: StoredJson) => StoredJson,
): (payload: StoredJson) => StoredJson {
  return (payload) => ({ ...payload, [key]: edit(StoredJsonSchema.parse(payload[key])) });
}

interface StaleVariant {
  readonly name: string;
  readonly agentRow?: (payload: StoredJson) => StoredJson;
  readonly terminalRow?: (payload: StoredJson) => StoredJson;
}

const PRE_351_MISSING_FIELDS = ["parentTerminalId", "roleLabel", "groupLabel"] as const;

const STALE_VARIANTS: readonly StaleVariant[] = [
  {
    name: "#384 第1条 #351 之前的格式：存下的 agent_upserted、terminal_upserted 摘要里没有 parentTerminalId、roleLabel、groupLabel",
    agentRow: editSummary("agent", (s) => withoutKeys(s, PRE_351_MISSING_FIELDS)),
    terminalRow: editSummary("terminal", (s) => withoutKeys(s, PRE_351_MISSING_FIELDS)),
  },
  {
    name: "#384 第2条 存下的 agent_upserted 摘要缺别的必有字段 name",
    agentRow: editSummary("agent", (s) => withoutKeys(s, ["name"])),
  },
  {
    name: "#384 第2条 存下的 terminal_upserted 摘要缺别的必有字段 name",
    terminalRow: editSummary("terminal", (s) => withoutKeys(s, ["name"])),
  },
  {
    name: "#384 第2条 存下的 agent_upserted 摘要字段类型对不上（turnSeq 存成字符串）",
    agentRow: editSummary("agent", (s) => ({ ...s, turnSeq: "1" })),
  },
  {
    name: "#384 第2条 存下的 terminal_upserted 摘要字段类型对不上（startedAt 存成数字）",
    terminalRow: editSummary("terminal", (s) => ({ ...s, startedAt: Date.parse(EVENT_TIME) })),
  },
  {
    name: "#384 第2条 存下的记录 kind 已不在当前约定里",
    agentRow: (payload) => ({ ...payload, kind: "agent_retired" }),
  },
];

function applyStaleVariant(
  paths: DbPaths,
  variant: StaleVariant,
  rows: { readonly agentSeq: number; readonly terminalSeq: number },
): void {
  if (variant.agentRow !== undefined) {
    rewriteStoredEvent(paths, rows.agentSeq, variant.agentRow);
  }
  if (variant.terminalRow !== undefined) {
    rewriteStoredEvent(paths, rows.terminalSeq, variant.terminalRow);
  }
}

/**
 * Board saw seq 1; seqs 2-3 were stored by the old version (rewritten per
 * variant); after the upgrade restart the service writes seq 4 in the current
 * format; the board then reconnects with afterSeq = 1.
 */
function seedStaleRowsInsideReplayRange(variant: StaleVariant): {
  readonly service: RunningService;
  readonly boardSeq: number;
  readonly latestSeq: number;
} {
  const paths = makeDbPaths();
  const before = startService(paths);
  const seenByBoard = before.bus.publishDurable(agentUpserted(1, "working"));
  const staleAgent = before.bus.publishDurable(agentUpserted(2, "working"));
  const staleTerminal = before.bus.publishDurable(terminalUpserted(3));
  stopService(before);
  applyStaleVariant(paths, variant, { agentSeq: staleAgent.seq, terminalSeq: staleTerminal.seq });

  const after = startService(paths);
  const latest = after.bus.publishDurable(agentUpserted(1, "idle"));
  return { service: after, boardSeq: seenByBoard.seq, latestSeq: latest.seq };
}

/**
 * Takes the first frame of a reconnect, runs `afterFirstFrame` (e.g. later
 * background changes), then closes subscribers and drains every frame the
 * connection still delivers. Deterministic: no timers.
 */
async function collectFrames(
  bus: BoardEventBus,
  afterSeq: number,
  afterFirstFrame: () => void = () => undefined,
): Promise<Segment5BoardEvent[]> {
  const stream = bus.subscribe(afterSeq, SNAPSHOT_SOURCE);
  const first = await stream.next();
  if (first.done === true) throw new Error("reconnect stream ended before sending any frame");
  afterFirstFrame();
  bus.closeAllSubscribers();
  const frames: Segment5BoardEvent[] = [first.value];
  for await (const frame of stream) {
    frames.push(frame);
  }
  return frames;
}

function expectEveryFrameMatchesContract(frames: readonly Segment5BoardEvent[]): void {
  for (const [index, frame] of frames.entries()) {
    const parsed = Segment5BoardEventSchema.safeParse(frame);
    expect(parsed.error?.issues, `frame #${String(index)} (${frame.kind})`).toBeUndefined();
  }
}

function durableChanges(frames: readonly Segment5BoardEvent[]): Segment5BoardEvent[] {
  return frames.filter(
    (frame) =>
      frame.kind === "agent_upserted" ||
      frame.kind === "agent_removed" ||
      frame.kind === "terminal_upserted" ||
      frame.kind === "terminal_removed",
  );
}

describe.each(STALE_VARIANTS)("$name", (variant) => {
  it("重连不抛错：先收到一帧 snapshot（reason: resync，内容是当前状态），这帧和之后每一帧都过当前看板事件约定", async () => {
    const { service, boardSeq, latestSeq } = seedStaleRowsInsideReplayRange(variant);

    const frames = await collectFrames(service.bus, boardSeq);

    expect(frames[0]).toMatchObject({ kind: "snapshot", reason: "resync", seq: latestSeq });
    expect(frames[0]).toHaveProperty("projects", CURRENT_PROJECTS);
    expectEveryFrameMatchesContract(frames);
  });

  it("#384 第3条 收到快照之后，后台再发生的 upsert、remove 照常推到这个连接，看板能逐条接上", async () => {
    const { service, boardSeq } = seedStaleRowsInsideReplayRange(variant);
    const live: DurableBoardEvent[] = [];

    const frames = await collectFrames(service.bus, boardSeq, () => {
      live.push(service.bus.publishDurable(agentUpserted(5, "working")));
      live.push(service.bus.publishDurable(terminalUpserted(6)));
      live.push(service.bus.publishDurable(agentRemoved(2)));
      live.push(service.bus.publishDurable(terminalRemoved(3)));
    });

    expect(frames[0]).toMatchObject({ kind: "snapshot", reason: "resync" });
    expectEveryFrameMatchesContract(frames);
    expect(durableChanges(frames)).toEqual(live);

    // Apply the frames with the board's contract rule: no frame may force
    // another resync, and the cursor must end on the last live change.
    let cursor: number | null = null;
    for (const frame of frames) {
      const decision = shouldApplySegment5BoardEvent(frame, cursor);
      expect(decision.resync, `${frame.kind} seq ${String(frame.seq)}`).toBe(false);
      if (decision.apply) {
        cursor = decision.nextDurableSeq;
      }
    }
    expect(cursor).toBe(live.at(-1)?.seq);
  });

  it("#384 第4条 这种记录在补发范围之外（序号不大于重连带来的序号）：照常逐条补发，不改发快照", async () => {
    const paths = makeDbPaths();
    const before = startService(paths);
    const staleAgent = before.bus.publishDurable(agentUpserted(2, "working"));
    const staleTerminal = before.bus.publishDurable(terminalUpserted(3));
    stopService(before);
    applyStaleVariant(paths, variant, { agentSeq: staleAgent.seq, terminalSeq: staleTerminal.seq });

    const after = startService(paths);
    const replayRange = [
      after.bus.publishDurable(agentUpserted(1, "idle")),
      after.bus.publishDurable(terminalRemoved(3)),
    ];
    const boardSeq = Math.max(staleAgent.seq, staleTerminal.seq);

    const frames = await collectFrames(after.bus, boardSeq);

    expect(frames.map((frame) => frame.kind)).not.toContain("snapshot");
    expect(durableChanges(frames)).toEqual(replayRange);
    expectEveryFrameMatchesContract(frames);
  });
});

it("#384 第4条 补发范围里的记录都合当前格式：照旧逐条补发原来的事件，不改发快照", async () => {
  const service = startService(makeDbPaths());
  const seenByBoard = service.bus.publishDurable(agentUpserted(1, "working"));
  const replayRange = [
    service.bus.publishDurable(agentUpserted(2, "working")),
    service.bus.publishDurable(terminalUpserted(3)),
    service.bus.publishDurable(agentUpserted(1, "idle")),
    service.bus.publishDurable(terminalRemoved(3)),
    service.bus.publishDurable(agentRemoved(2)),
  ];

  const frames = await collectFrames(service.bus, seenByBoard.seq);

  expect(frames.map((frame) => frame.kind)).not.toContain("snapshot");
  expect(durableChanges(frames)).toEqual(replayRange);
  expectEveryFrameMatchesContract(frames);
});

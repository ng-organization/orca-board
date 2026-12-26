import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema, deriveLocalProjectId, type AgentSummary } from "@orca-board/contract";
import { expect, vi } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeHerdrClient, createClock } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

export const WAIT_REC: HerdrStatus = { state: "working", app: "claude-code", title: "wait next" };

const cleanups: (() => Promise<void> | void)[] = [];

export async function runTurnStarterCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function appendJsonLine(filePath: string, record: Readonly<Record<string, unknown>>): void {
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function buildClaudeTerminal(cwd: string, nowMs: number): HerdrTerminal {
  return {
    address: "t1",
    name: "liaison-unit",
    parent: null,
    labels: { "herdr.seen": "1" },
    argv: ["claude"],
    cwd,
    state: "live",
    created_ms: nowMs - 60_000,
    title: "Wait",
    turn: 1,
    reported: true,
    pid: process.pid,
    status: { state: "done", app: "claude-code" },
    status_ms: nowMs - 20_000,
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd },
  };
}

/** Counts lookups and file reads, so a test can tell when a round has read the transcript to the end. */
interface TranscriptReads {
  started: number;
  inFlight: number;
}

interface TranscriptBoard {
  readonly board: BoardService;
  readonly herdr: FakeHerdrClient;
  readonly clock: ReturnType<typeof createClock>;
  readonly filePath: string;
  readonly reads: TranscriptReads;
  readonly currentAgent: () => AgentSummary;
}

function countReads(reads: TranscriptReads): FileSliceReaderPort {
  const reader = createLocalFileSliceReader();
  const counted = async <T>(work: Promise<T>): Promise<T> => {
    reads.started += 1;
    reads.inFlight += 1;
    try {
      return await work;
    } finally {
      reads.inFlight -= 1;
    }
  };
  return {
    statFile: (filePath) => counted(reader.statFile(filePath)),
    readRange: (filePath, offsetBytes, maxBytes) => counted(reader.readRange(filePath, offsetBytes, maxBytes)),
    readTail: (filePath, maxBytes) => counted(reader.readTail(filePath, maxBytes)),
  };
}

export async function startBoardWithTranscript(
  locate: (filePath: string) => "located" | "empty" | "fail",
): Promise<TranscriptBoard> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-turn-starter-unit-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const filePath = join(root, "session.jsonl");
  const clock = createClock();
  const reads: TranscriptReads = { started: 0, inFlight: 0 };
  appendJsonLine(filePath, { type: "user", timestamp: new Date(clock.ms - 30_000).toISOString(), message: { role: "user", content: "Start waiting" } });
  appendJsonLine(filePath, { type: "assistant", timestamp: new Date(clock.ms - 25_000).toISOString(), message: { role: "assistant", content: "Ready" } });

  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new FakeHerdrClient([], [buildClaudeTerminal(root, clock.ms)]);
  const sessionId = ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655441999");
  const board = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: ({ machineCode, cwd }) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "app" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 24, now: () => new Date(clock.ms) }),
    logger: createNoopLogger(),
    sessionLocator: {
      locate: () => {
        reads.started += 1;
        const mode = locate(filePath);
        if (mode === "empty") return Promise.resolve({ kind: "empty" });
        if (mode === "fail") return Promise.reject(new Error("remote read failed"));
        return Promise.resolve({
          kind: "located",
          session: { provider: "claude_code", sessionId, filePath, fullFilePath: null, fileExists: true },
        });
      },
    },
    localFileReader: countReads(reads),
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(clock.ms),
  });
  cleanups.push(async () => { await board.stop(); store.close(); });
  await board.start();
  const currentAgent = (): AgentSummary => {
    const found = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents)[0];
    if (found === undefined) throw new Error("expected agent");
    return found;
  };
  return { board, herdr, clock, filePath, reads, currentAgent };
}

type Records = Readonly<Record<string, HerdrStatus>>;
export type LocateMode = "located" | "empty" | "fail";

export const NOTIFICATION = "<task-notification><task-id>w1</task-id><status>completed</status></task-notification>";

export interface Liaison {
  readonly report: (state: "working" | "done", records: Records) => Promise<void>;
  /** 跑一轮看板的定时读取，等它把对话记录读完。 */
  readonly readTranscript: () => Promise<void>;
  readonly status: () => AgentSummary["status"];
  readonly write: (record: Readonly<Record<string, unknown>>) => void;
  readonly user: (content: unknown) => void;
  readonly reply: (text: string) => void;
  readonly toolResult: (bytes: number) => void;
  readonly midTurnNotification: () => void;
}

export async function startLiaison(locate: () => LocateMode = () => "located"): Promise<Liaison> {
  const env = await startBoardWithTranscript(locate);
  const { board, herdr, clock, filePath, reads, currentAgent } = env;
  const write = (record: Readonly<Record<string, unknown>>): void => {
    clock.ms += 100;
    appendJsonLine(filePath, { timestamp: new Date(clock.ms).toISOString(), ...record });
  };
  const report = async (state: "working" | "done", records: Records): Promise<void> => {
    clock.ms += 100;
    await herdr.emit("status", "t1", {
      status: { state, app: "claude-code" }, records, reported: true, status_ms: clock.ms,
    });
  };
  const readTranscript = async (): Promise<void> => {
    const before = reads.started;
    // 上一次读取还没完时这一次会被跳过，所以没读起来就再来一次。
    await vi.waitFor(async () => {
      await board.pollMachinesOnce();
      expect(reads.started).toBeGreaterThan(before);
    });
    await vi.waitFor(() => { expect(reads.inFlight).toBe(0); });
  };
  await readTranscript();
  return {
    report, readTranscript,
    status: () => currentAgent().status,
    write,
    user: (content: unknown) => { write({ type: "user", message: { role: "user", content } }); },
    reply: (text: string) => { write({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }); },
    toolResult: (bytes: number) => {
      write({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "x".repeat(bytes) }] },
      });
    },
    midTurnNotification: () => {
      write({
        type: "attachment",
        attachment: {
          type: "queued_command", commandMode: "task-notification",
          origin: { kind: "task-notification" }, prompt: NOTIFICATION,
        },
      });
    },
  };
}

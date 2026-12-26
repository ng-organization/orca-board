import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema, deriveLocalProjectId, type AgentSummary } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrStatus, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
export type { FileSliceReaderPort };
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeHerdrClient, boxMachine, createClock } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

export const WAIT_REC: HerdrStatus = { state: "working", app: "claude-code", title: "wait next" };
export const NOTIFICATION = "<task-notification><task-id>w1</task-id><status>completed</status></task-notification>";

export type LocateMode = "located" | "empty" | "fail";

const cleanups: (() => Promise<void> | void)[] = [];

export async function runTurnStarterCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

function appendJsonLine(filePath: string, record: Readonly<Record<string, unknown>>): void {
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function buildClaudeTerminal(address: string, cwd: string, nowMs: number): HerdrTerminal {
  return {
    address,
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

interface TranscriptReads {
  started: number;
  tailReads: number;
  rangeReads: number;
  inFlight: number;
}

export interface TranscriptBoard {
  readonly board: BoardService;
  readonly herdr: FakeHerdrClient;
  readonly clock: ReturnType<typeof createClock>;
  readonly filePath: string;
  readonly reads: TranscriptReads;
  readonly currentAgent: () => AgentSummary;
}

function countReads(
  reads: TranscriptReads,
  wrapReader?: (reader: FileSliceReaderPort) => FileSliceReaderPort,
): FileSliceReaderPort {
  const baseReader = createLocalFileSliceReader();
  const reader = wrapReader !== undefined ? wrapReader(baseReader) : baseReader;
  const counted = async <T>(work: Promise<T>, kind: "other" | "tail" | "range" = "other"): Promise<T> => {
    reads.started += 1;
    if (kind === "tail") reads.tailReads += 1;
    if (kind === "range") reads.rangeReads += 1;
    reads.inFlight += 1;
    try {
      return await work;
    } finally {
      reads.inFlight -= 1;
    }
  };
  return {
    statFile: (filePath) => counted(reader.statFile(filePath)),
    readRange: (filePath, offsetBytes, maxBytes) => counted(reader.readRange(filePath, offsetBytes, maxBytes), "range"),
    readTail: (filePath, maxBytes) => counted(reader.readTail(filePath, maxBytes), "tail"),
  };
}

export interface TranscriptBoardOptions {
  readonly remote?: boolean;
  readonly initialRecords?: readonly Readonly<Record<string, unknown>>[];
  readonly wrapReader?: (reader: FileSliceReaderPort) => FileSliceReaderPort;
}

export async function startBoardWithTranscript(
  locate: (filePath: string) => LocateMode,
  options?: TranscriptBoardOptions,
): Promise<TranscriptBoard> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-turn-starter-unit-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const filePath = join(root, "session.jsonl");
  const clock = createClock();
  const reads: TranscriptReads = { started: 0, tailReads: 0, rangeReads: 0, inFlight: 0 };
  const seed = options?.initialRecords ?? [
    { type: "user", timestamp: new Date(clock.ms - 30_000).toISOString(), message: { role: "user", content: "Start waiting" } },
    { type: "assistant", timestamp: new Date(clock.ms - 25_000).toISOString(), message: { role: "assistant", content: "Ready" } },
  ];
  writeFileSync(filePath, seed.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");

  const remote = options?.remote === true;
  const box = remote ? boxMachine("connected") : null;
  const address = box === null ? "t1" : `${box.name}/t1`;
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new FakeHerdrClient(box === null ? [] : [box], [buildClaudeTerminal(address, root, clock.ms)]);
  const herdrClient: HerdrClientPort = box === null
    ? herdr
    : {
        start: (handlers) => herdr.start(handlers),
        listTerminals: () => herdr.listTerminals(),
        listMachines: () => herdr.listMachines(),
        execOnMachine: ({ argv, inputBase64 = "" }: RemoteExecParams): Promise<HerdrExecResult> => {
          reads.started += 1;
          reads.tailReads += 1;
          const [command = "", ...args] = argv;
          const result = spawnSync(command, args, {
            input: Buffer.from(inputBase64, "base64"),
            env: { PATH: process.env["PATH"], HOME: root },
            maxBuffer: 64 * 1024 * 1024,
          });
          return Promise.resolve(fakeHcExecResult({ stdout: result.stdout, stderr: result.stderr, code: result.status }));
        },
        isConnected: () => herdr.isConnected(),
        close: () => herdr.close(),
      };
  const sessionId = ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655440099");
  const board = createBoardService({
    herdrClient,
    projectResolver: {
      resolveProject: ({ machineCode, cwd }) =>
        Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "app" }),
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
        if (mode === "fail") return Promise.reject(new Error("read failed"));
        return Promise.resolve({
          kind: "located",
          session: { provider: "claude_code", sessionId, filePath, fullFilePath: null, fileExists: true },
        });
      },
    },
    localFileReader: countReads(reads, options?.wrapReader),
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

export interface Liaison {
  readonly report: (state: "working" | "done", records: Records) => Promise<void>;
  readonly pollOnce: () => Promise<void>;
  readonly readTranscript: () => Promise<void>;
  readonly status: () => AgentSummary["status"];
  readonly write: (record: Readonly<Record<string, unknown>>) => void;
  readonly user: (content: unknown) => void;
  readonly reply: (text: string) => void;
  readonly toolResult: (bytes: number) => void;
  readonly midTurnNotification: () => void;
  readonly reads: TranscriptReads;
  readonly filePath: string;
  readonly clock: ReturnType<typeof createClock>;
  readonly herdr: FakeHerdrClient;
  readonly currentAgent: () => AgentSummary;
}

export async function startLiaison(
  locate: () => LocateMode = () => "located",
  options?: TranscriptBoardOptions,
): Promise<Liaison> {
  const env = await startBoardWithTranscript(locate, options);
  const { board, herdr, clock, filePath, reads, currentAgent } = env;
  const address = options?.remote === true ? "box/t1" : "t1";
  const write = (record: Readonly<Record<string, unknown>>): void => {
    clock.ms += 100;
    appendJsonLine(filePath, { timestamp: new Date(clock.ms).toISOString(), ...record });
  };
  const report = async (state: "working" | "done", records: Records): Promise<void> => {
    clock.ms += 100;
    await herdr.emit("status", address, {
      status: { state, app: "claude-code" },
      records,
      reported: true,
      status_ms: clock.ms,
    });
  };
  const readTranscript = async (): Promise<void> => {
    const before = reads.started;
    await vi.waitFor(async () => {
      await board.pollMachinesOnce();
      expect(reads.started).toBeGreaterThan(before);
    }, { interval: 2 });
    await vi.waitFor(() => { expect(reads.inFlight).toBe(0); }, { interval: 2 });
  };
  await readTranscript();
  return {
    report,
    pollOnce: () => board.pollMachinesOnce(),
    readTranscript,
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
          type: "queued_command",
          commandMode: "task-notification",
          origin: { kind: "task-notification" },
          prompt: NOTIFICATION,
        },
      });
    },
    reads,
    filePath,
    clock,
    herdr,
    currentAgent,
  };
}

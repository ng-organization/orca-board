// A real board over conversation files whose content and modification time are set apart from each other.
// The fake core, fake clock and stepping come from board-queue-lag-test-fixture.ts; added here are a store that
// can already hold a last activity time, and sessions made of two files. Remote commands run as sent, on this
// machine, against real files in a temporary directory.
import { spawnSync } from "node:child_process";
import { appendFileSync, utimesSync } from "node:fs";
import { basename } from "node:path";
import { AgentIdSchema, ConversationSessionIdSchema, deriveLocalProjectId, type AgentSummary } from "@orca-board/contract";
import { expect, vi } from "vitest";
import type { LocatedSession } from "../adapters/conversation-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MIN, iso } from "./board-activity-1124-test-fixture.ts";
import {
  BOX, LagCore, POLL_MS, createLagScene, cwdOf, listed, makeTempDir, runFor, settle, startScene, stopScenes, worker,
  type LagScene,
} from "./board-queue-lag-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

export const HOUR = 60 * MIN;
/** One polling interval plus the second it may take to publish. */
export const ONE_ROUND_MS = POLL_MS + 1_000;

export interface Place { readonly where: string; readonly address: string; readonly id: string }
/** The same conversation on this machine and on a remote one. */
export const PLACES: readonly Place[] = [
  { where: "local", address: "t1", id: "m1:t1" },
  { where: "remote", address: "box/t1", id: "m2:t1" },
];

export interface Conversation {
  readonly filePath: string;
  readonly fullFilePath?: string;
  /** Last activity the database already holds for this session when the board starts. */
  readonly storedAtMs?: number;
}

export interface RecordSceneOptions {
  /** Terminal address to conversation. */
  readonly conversations: Readonly<Record<string, Conversation>>;
  readonly machines?: HerdrMachineView[];
  readonly terminalPatch?: Partial<HerdrTerminal>;
  /** Runs once the fake core answers remote commands for real, before the board starts. */
  readonly beforeStart?: (core: LagCore) => void;
}

const stops: (() => Promise<void>)[] = [];

export async function stopRecordScenes(): Promise<void> {
  while (stops.length > 0) await stops.pop()?.();
  await stopScenes();
}

/** One JSON line; `padBytes` makes the record that much longer. */
function recordLine(fields: Readonly<Record<string, string>>, padBytes: number): string {
  return `${JSON.stringify({ ...fields, text: "x".repeat(padBytes) })}\n`;
}

export const timed = (atMs: number, padBytes = 0): string => recordLine({ type: "assistant", timestamp: iso(atMs) }, padBytes);
export const agyStep = (atMs: number): string => recordLine({ type: "PLANNER_RESPONSE", created_at: iso(atMs) }, 0);
export const untimed = (padBytes = 0): string => recordLine({ type: "mode" }, padBytes);

/** Changes the modification time only. */
export function touch(filePath: string, atMs: number): void {
  utimesSync(filePath, atMs / 1_000, atMs / 1_000);
}

/** Appends to the file, then sets its modification time to `modifiedMs`. */
export function append(filePath: string, content: string, modifiedMs: number): void {
  appendFileSync(filePath, content);
  touch(filePath, modifiedMs);
}

export function newFile(content: string, modifiedMs: number, name = "conversation.jsonl"): string {
  const filePath = `${makeTempDir()}/${name}`;
  append(filePath, content, modifiedMs);
  return filePath;
}

function runHere({ argv, inputBase64 = "" }: RemoteExecParams, homeDir: string): HerdrExecResult {
  const [command = "", ...args] = argv;
  const { stdout, stderr, status } = spawnSync(command, args, {
    input: Buffer.from(inputBase64, "base64"), env: { PATH: process.env["PATH"], HOME: homeDir }, maxBuffer: 64 * 1024 * 1024,
  });
  return fakeHcExecResult({ stdout, stderr, code: status });
}

const sessionIdOf = (cwd: string) => ConversationSessionIdSchema.parse(`s-${basename(cwd)}`);
const agentIdOf = (address: string) => AgentIdSchema.parse(address.startsWith("box/") ? `m2:${address.slice(4)}` : `m1:${address}`);

/** Starts the board and runs its first round. */
export async function startRecordScene(options: RecordSceneOptions): Promise<LagScene> {
  const homeDir = makeTempDir();
  const conversations = Object.entries(options.conversations);
  const core = new LagCore(options.machines ?? [BOX], conversations.map(([address]) => worker(address, options.terminalPatch)));
  core.respond = (params) => runHere(params, homeDir);
  options.beforeStart?.(core);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  for (const [address, { filePath, fullFilePath, storedAtMs }] of conversations) {
    if (storedAtMs === undefined) continue;
    store.upsertConversationSession({
      agentId: agentIdOf(address), sessionId: sessionIdOf(cwdOf(address)), provider: "claude_code",
      filePath, fullFilePath: fullFilePath ?? null, nowIso: iso(storedAtMs), markCurrent: true, recordActivity: true,
    });
  }
  const byCwd = new Map(conversations.map(([address, conversation]) => [cwdOf(address), conversation]));
  const board = createBoardService({
    herdrClient: core, store, logger: createNoopLogger(),
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5_000, retentionMaxHours: 24 }),
    projectResolver: {
      resolveProject: ({ machineCode }) =>
        Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, "/work"), machineCode, name: "work" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    sessionLocator: {
      locate: ({ cwd, provider }) => {
        const found = byCwd.get(cwd);
        if (found === undefined) return Promise.resolve({ kind: "empty" });
        const session: LocatedSession = {
          provider, sessionId: sessionIdOf(cwd), filePath: found.filePath, fullFilePath: found.fullFilePath ?? null, fileExists: true,
        };
        return Promise.resolve({ kind: "located", session });
      },
    },
    activityThrottleMs: 0, crashedAgentRetentionHours: 24, machinePollIntervalMs: POLL_MS,
  });
  const scene: LagScene = { ...createLagScene({ core }), board, store };
  stops.push(async () => { await board.stop(); store.close(); });
  startScene(scene);
  await runFor(scene, ONE_ROUND_MS);
  return scene;
}

/** Moves the clock in one jump, then lets the work that piled up finish. */
export async function jump(scene: LagScene, ms: number): Promise<void> {
  vi.advanceTimersByTime(ms);
  scene.core.finishDueReads();
  await settle();
}

type Shown = Pick<AgentSummary, "lastActivityAt" | "anomaly">;

/** What the list says about this agent right now. */
export function shown(scene: LagScene, id: string): Shown {
  const agent = listed(scene, id);
  return { lastActivityAt: agent?.lastActivityAt, anomaly: agent?.anomaly ?? null };
}

/** What each event pushed to the page said about this agent, in order; an event without a time is left out. */
function pushedStates(scene: LagScene, id: string): readonly Shown[] {
  const agentId = AgentIdSchema.parse(id);
  const states = scene.events.flatMap((event): Shown[] => {
    if (event.kind === "snapshot") return event.projects.flatMap((p) => p.agents).filter((a) => a.id === agentId);
    if (event.kind === "agent_upserted" && event.agent.id === agentId) return [event.agent];
    return event.kind === "agent_activity" && event.agentId === agentId ? [event] : [];
  });
  return states.filter((state) => state.lastActivityAt !== undefined)
    .map(({ lastActivityAt, anomaly }) => ({ lastActivityAt, anomaly: anomaly ?? null }));
}

/** Every last activity time pushed to the page for this agent, without repeats, in order. */
export function pushedTimes(scene: LagScene, id: string): readonly (string | undefined)[] {
  return [...new Set(pushedStates(scene, id).map((state) => state.lastActivityAt))];
}

/** What the page was last told about this agent. */
export const lastPushed = (scene: LagScene, id: string): Shown | undefined => pushedStates(scene, id).at(-1);

/** How an agent looks that works but has been silent since `atMs`. */
export const stalledSince = (atMs: number): Shown => ({ lastActivityAt: iso(atMs), anomaly: { kind: "stalled", since: iso(atMs) } });

export interface RemoteFiles {
  readonly ids: readonly string[];
  readonly files: readonly string[];
  readonly conversations: Readonly<Record<string, Conversation>>;
}

/** 远端这几个 AI 的对话文件：终端名 → 文件。 */
export function remoteFiles(count: number, content: string, modifiedMs: number, stored: Pick<Conversation, "storedAtMs"> = {}): RemoteFiles {
  const names = [...Array(count).keys()].map((i) => `t${String(i + 1)}`);
  const files = new Map(names.map((name) => [name, newFile(content, modifiedMs)]));
  const conversations = Object.fromEntries([...files].map(([name, filePath]) => [`box/${name}`, { filePath, ...stored }]));
  return { ids: names.map((name) => `m2:${name}`), files: [...files.values()], conversations };
}

/** 跑 `count` 轮，每轮最多一条远程命令。 */
export async function rounds(scene: LagScene, count: number): Promise<void> {
  for (let round = 1; round <= count; round += 1) {
    const before = scene.core.reads.length;
    await runFor(scene, POLL_MS);
    expect(scene.core.reads.length - before, "remote commands sent in one round").toBeLessThanOrEqual(1);
  }
}

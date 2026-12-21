// #1108 验收测试共用：真实 SQLite 文件 + 表触发器记写入次数、同步读盘的本地文件端口、可改状态的假终端、
// 计数的假定位器（每调一次，在真机上就是一轮 ps / lsof）、订阅事件收集器。本文件不是被测代码。
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, TerminalIdSchema,
  type AgentProvider, type ConversationEvent, type ConversationSessionId,
} from "@orca-board/contract";
import { vi } from "vitest";
import type { LocatedSession } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { FileRangeResult, FileSliceReaderPort, FileStatResult } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore, type StoragePort, type StoredConversationSession } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService, type ConversationService } from "./conversation-service.ts";

export type IdleProvider = Extract<AgentProvider, "agy" | "claude_code">;
type RuntimeStatus = Extract<AgentRuntimeTarget["summary"]["status"], "idle" | "working">;

export const AGENT = AgentIdSchema.parse("m1:t1108");
export const S_IDLE = ConversationSessionIdSchema.parse("sess-idle-1108");
export const S_KNOWN_OLD = ConversationSessionIdSchema.parse("sess-known-old-1108");
export const S_BRAND_NEW = ConversationSessionIdSchema.parse("sess-brand-new-1108");
/** 该会话真实的最后活动时间（会话文件最后一次被 AI 写入的时刻），早于网页打开时刻。 */
export const REAL_LAST_ACTIVITY = "2026-12-06T09:00:00.000Z";
const OLD_SESSION_ACTIVITY = "2026-12-06T08:00:00.000Z";
export const PAGE_OPENED_AT = new Date("2026-12-06T10:10:00.000Z");
export const SEEDED_TITLE = "fix login flow";
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const STEP_MS = 100;

let stepIndex = 100;
/** 按 provider 生成一行会话记录：owner 发的话或 AI 的回复，文字原样出现在对话块的 text 里。 */
export function lineOf(provider: IdleProvider, who: "owner" | "reply", text: string): string {
  stepIndex += 1;
  if (provider === "agy") {
    return `${JSON.stringify({ step_index: stepIndex, type: who === "owner" ? "USER_INPUT" : "PLANNER_RESPONSE", content: text })}\n`;
  }
  return `${JSON.stringify({ type: who === "owner" ? "user" : "assistant", message: { content: text } })}\n`;
}

function historyOf(provider: IdleProvider, marker: string): string {
  const title = provider === "claude_code" ? `${JSON.stringify({ type: "ai-title", aiTitle: SEEDED_TITLE })}\n` : "";
  return `${title}${lineOf(provider, "owner", `${marker} question`)}${lineOf(provider, "reply", `${marker} answer`)}`;
}

const MISSING_STAT: FileStatResult = { exists: false, inode: "", sizeBytes: 0, mtimeMs: 0 };

function statNow(filePath: string): FileStatResult {
  if (!existsSync(filePath)) return MISSING_STAT;
  const st = statSync(filePath);
  return { exists: true, inode: `${String(st.dev)}:${String(st.ino)}`, sizeBytes: st.size, mtimeMs: st.mtimeMs };
}

function sliceNow(filePath: string, offsetOf: (size: number) => number, maxBytes: number): FileRangeResult {
  const st = statNow(filePath);
  if (!st.exists) return { exists: false, inode: "", sizeBytes: 0, offsetBytes: 0, bytes: Buffer.alloc(0) };
  const all = readFileSync(filePath);
  const offsetBytes = Math.max(0, Math.min(all.length, offsetOf(all.length)));
  const bytes = all.subarray(offsetBytes, offsetBytes + Math.max(0, Math.floor(maxBytes)));
  return { exists: true, inode: st.inode, sizeBytes: all.length, offsetBytes, bytes };
}

/** 读真实文件，但同步读完再交回：跟读的每一步都只走微任务，假时钟推进时不会漏掉轮次。 */
function createSyncFileReader(): FileSliceReaderPort {
  return {
    statFile: (p) => Promise.resolve(statNow(p)),
    readRange: (p, offset, max) => Promise.resolve(sliceNow(p, () => Math.floor(offset), max)),
    readTail: (p, max) => Promise.resolve(sliceNow(p, (size) => size - Math.floor(max), max)),
  };
}

/** 在同一个 SQLite 文件上另开一个连接，给 conversation_sessions 挂写入触发器：只要表里有行被插入、改写或删除就记一笔。 */
function attachWriteAudit(dbFile: string): { readonly count: () => number; readonly close: () => void } {
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE t1108_conv_session_writes (op TEXT NOT NULL, session_id TEXT NOT NULL);
    CREATE TRIGGER t1108_ins AFTER INSERT ON conversation_sessions BEGIN INSERT INTO t1108_conv_session_writes VALUES ('insert', NEW.session_id); END;
    CREATE TRIGGER t1108_upd AFTER UPDATE ON conversation_sessions BEGIN INSERT INTO t1108_conv_session_writes VALUES ('update', NEW.session_id); END;
    CREATE TRIGGER t1108_del AFTER DELETE ON conversation_sessions BEGIN INSERT INTO t1108_conv_session_writes VALUES ('delete', OLD.session_id); END;
  `);
  const countStmt = db.prepare("SELECT COUNT(*) AS n FROM t1108_conv_session_writes");
  return {
    count: () => {
      const n = countStmt.get()?.["n"];
      if (typeof n !== "number") throw new TypeError("write audit count is not a number");
      return n;
    },
    close: () => { db.close(); },
  };
}

function buildRuntime(provider: IdleProvider, status: RuntimeStatus): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1108", name: "idle-worker", parent: null, labels: {}, argv: [provider === "agy" ? "agy" : "claude"], state: "live",
    cwd: "/workspace/demo", created_ms: 1700000000000, title: "", turn: 1, reported: true, pid: 4242,
    foreground: { name: provider === "agy" ? "agy" : "claude", pid: 4243, argv: [], cwd: "/workspace/demo" }, status: { state: status },
  };
  return {
    summary: {
      id: AGENT, terminalId: TerminalIdSchema.parse(AGENT), machineCode: LOCAL_MACHINE_CODE, machineLabel: "local", projectId: PROJECT_ID,
      name: "idle-worker", parentTerminalId: null, roleLabel: null, groupLabel: null, provider, status, waitingKind: null,
      statusSince: "2026-12-06T09:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" }, terminal, hcAddress: "t1108",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

export interface IdleHarness {
  readonly provider: IdleProvider; readonly store: StoragePort; readonly service: ConversationService;
  readonly files: { readonly idle: string; readonly knownOld: string; readonly brandNew: string };
  readonly sessionOf: (id: ConversationSessionId) => LocatedSession;
  readonly locateCalls: () => number; readonly writes: () => number;
  readonly row: (id: ConversationSessionId) => StoredConversationSession | null;
  readonly setLocated: (session: LocatedSession) => void;
  /** 终端状态变化：看板运行态跟着变，并发出终端生命周期 updated 事件（真机上由 herdr 状态推送触发）。 */
  readonly terminalUpdated: (status: RuntimeStatus) => void;
  readonly close: () => void;
}

function makeBoard(getRuntime: () => AgentRuntimeTarget, listeners: Set<AgentLifecycleListener>): BoardService {
  return {
    getAgentRuntime: (id) => (id === AGENT ? getRuntime() : null), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(), listMachineStates: vi.fn(),
    pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(), getTerminalRuntime: vi.fn(), readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
}

const NO_HERDR: HerdrClientPort = {
  start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
};

function seedFiles(dir: string, provider: IdleProvider): IdleHarness["files"] {
  const files = { idle: join(dir, "idle.jsonl"), knownOld: join(dir, "known-old.jsonl"), brandNew: join(dir, "brand-new.jsonl") };
  writeFileSync(files.idle, historyOf(provider, "idle-history"), "utf8");
  writeFileSync(files.knownOld, historyOf(provider, "old-history"), "utf8");
  return files;
}

/**
 * 一个本地空闲终端：当前会话 S_IDLE 的文件已存在且已定位过（库里已有记录，last_activity_at 为真实最后活动时间），
 * 另有一个此前用过的旧会话 S_KNOWN_OLD。库是临时目录里的真实 SQLite 文件。
 */
export function makeIdleHarness(provider: IdleProvider): IdleHarness {
  const dir = mkdtempSync(join(tmpdir(), "orca-1108-"));
  const files = seedFiles(dir, provider);
  const fullOf = (file: string): string | null => (provider === "agy" ? file.replace(/\.jsonl$/u, "_full.jsonl") : null);
  const pathOf = new Map<ConversationSessionId, string>([[S_IDLE, files.idle], [S_KNOWN_OLD, files.knownOld], [S_BRAND_NEW, files.brandNew]]);
  const sessionOf = (id: ConversationSessionId): LocatedSession => {
    const filePath = pathOf.get(id) ?? files.brandNew;
    return { provider, sessionId: id, filePath, fullFilePath: fullOf(filePath), fileExists: existsSync(filePath) };
  };
  const dbFile = join(dir, "board.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const seed = (id: ConversationSessionId, nowIso: string, current: boolean): void => {
    const s = sessionOf(id);
    store.upsertConversationSession({ agentId: AGENT, sessionId: id, provider, filePath: s.filePath, fullFilePath: s.fullFilePath, nowIso, title: SEEDED_TITLE, markCurrent: current });
  };
  seed(S_KNOWN_OLD, OLD_SESSION_ACTIVITY, false);
  seed(S_IDLE, REAL_LAST_ACTIVITY, true);
  const audit = attachWriteAudit(dbFile);
  let runtime = buildRuntime(provider, "idle");
  let located = sessionOf(S_IDLE);
  let turnSeq = 1;
  const locate = vi.fn(() => Promise.resolve({ kind: "located" as const, session: located }));
  const listeners = new Set<AgentLifecycleListener>();
  const service = createConversationService({
    boardService: makeBoard(() => runtime, listeners), herdrClient: NO_HERDR, store, sessionLocator: { locate },
    logger: createNoopLogger(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    localFileReader: createSyncFileReader(), homeDir: "/home/dev", now: () => new Date(),
  });
  return {
    provider, store, service, files, sessionOf,
    locateCalls: () => locate.mock.calls.length, writes: audit.count,
    row: (id) => store.getConversationSession(AGENT, id),
    setLocated: (session) => { located = session; },
    terminalUpdated: (status) => {
      turnSeq += 1;
      runtime = buildRuntime(provider, status);
      for (const fn of listeners) fn({ kind: "updated", agentId: AGENT, status, turnSeq });
    },
    close: () => { service.close(); audit.close(); store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** 假时钟（Date 跟着走）按 100ms 一步推进，每步之间让跟读把已排上的活干完。 */
export async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= STEP_MS) await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, left));
}

/** 在 withinMs 假时间内一步步推进，直到 done() 成立；返回实际用掉的假时间（没等到就返回 null）。 */
export async function advanceUntil(done: () => boolean, withinMs: number): Promise<number | null> {
  for (let used = 0; used <= withinMs; used += STEP_MS) {
    if (done()) return used;
    await vi.advanceTimersByTimeAsync(STEP_MS);
  }
  return done() ? withinMs : null;
}

export function useIdleClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: PAGE_OPENED_AT });
}

export interface OpenedPage { readonly events: ConversationEvent[]; readonly close: () => Promise<void>; }

/** 浏览器打开会话页：订阅对话流，后台把收到的事件攒起来。 */
export function openConversationPage(h: IdleHarness): OpenedPage {
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT, undefined, ac.signal);
  if (!sub.ok) throw new Error(`subscribe failed: ${sub.code}`);
  const events: ConversationEvent[] = [];
  const drained = (async () => { for await (const ev of sub.stream) events.push(ev); })();
  return { events, close: async () => { ac.abort(); await drained; } };
}

export function appendLines(file: string, text: string): void {
  appendFileSync(file, text, "utf8");
}

/** 对话流里是否已收到某会话、含指定文字的对话块。 */
export function hasBlockWithText(events: readonly ConversationEvent[], sessionId: ConversationSessionId, text: string): boolean {
  return events.some((ev) => ev.kind === "conversation_blocks_appended" && ev.sessionId === sessionId && ev.blocks.some((b) => "text" in b && b.text === text));
}

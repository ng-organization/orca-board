import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { HerdrTerminalSchema, type HerdrClientPort, type HerdrTerminal } from "../../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../../adapters/logger.ts";
import { PerMachineSerialQueue } from "../../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import type { BoardService } from "../board-service.ts";
import { createConversationService, type ConversationService } from "../conversation-service.ts";
import {
  observeHandStartedClaude,
  type ObservedAsk,
  type ObservedCheckStep,
} from "./questions.observed-ask-test-fixture.ts";

// A hand-started Claude Code that waits on an approval. The board reads its record file with the real conversation
// service, so home paths are shortened, long inputs are cut and only a page of blocks comes back, as in production.
// The rows below have the shape Claude Code 2.1.356 writes: parallel calls are one row each, and every message row
// says which directory Claude Code was in.

const HOME = "/home/dev";
export const CWD = `${HOME}/demo-repo`;
const SESSION_ID = ConversationSessionIdSchema.parse("sess-file-approval");

export type Row = Readonly<Record<string, unknown>>;

function row(type: string, rest: Row): Row {
  return { type, isSidechain: false, sessionId: SESSION_ID, timestamp: "2026-12-23T09:16:00.000Z", cwd: CWD, ...rest };
}

/** The AI calls a tool; without a result row the call is still waiting. */
export function calls(id: string, name: string, input: Row): Row {
  return row("assistant", { message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
}

export function returned(id: string, toolUseResult?: Row): Row {
  return row("user", {
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
    ...(toolUseResult === undefined ? {} : { toolUseResult }),
  });
}

export function terminalIn(cwd: string, foregroundCwd: string = cwd): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address: "t1", name: "hand-started", argv: ["claude"], cwd, state: "live", created_ms: 0, pid: 4242,
    foreground: { pid: 4243, name: "claude", argv: ["claude"], cwd: foregroundCwd },
  });
}

type RecordReadFault = "none" | "throw" | "fail" | "terminal_fallback" | "hang";

export interface FileAsk extends ObservedAsk {
  /** The AI (or the owner in the terminal) wrote more into the record file. */
  record(...rows: readonly Row[]): void;
  setRecordFault(fault: RecordReadFault): void;
}

export interface FileAskSetup {
  readonly rows: readonly Row[];
  /** What the terminal shows now, and after each answer it takes. */
  readonly screens: readonly string[];
  readonly terminal?: HerdrTerminal;
  readonly waitingKind?: "answer" | "approval";
  readonly recordFault?: RecordReadFault;
  readonly statusText?: string;
  readonly statusMs?: number;
  readonly logger?: ServerLogger;
  readonly onStep?: (step: ObservedCheckStep) => void;
  readonly onReadLiveTerminal?: (current: HerdrTerminal) => HerdrTerminal;
  readonly onAfterKeys?: () => void;
}

const CORRUPT_FALLBACK_LINES = "corrupt-1\ncorrupt-2\ncorrupt-3\n";
const unused = (): Promise<never> => Promise.reject(new Error("a local AI needs no herdr-core call here"));
const HERDR: HerdrClientPort = {
  start: () => Promise.resolve(), listTerminals: unused, listMachines: unused, execOnMachine: unused,
  isConnected: () => true, close: () => Promise.resolve(),
};

function wrapRecordFault(inner: ConversationService, getFault: () => RecordReadFault): ConversationService {
  return {
    getConversation: (identity, input) => {
      const fault = getFault();
      if (fault === "throw") return Promise.reject(new Error("record read threw"));
      if (fault === "fail") {
        return Promise.resolve({ ok: false, code: "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE", agentId: input.agentId });
      }
      if (fault === "hang") return new Promise(() => undefined);
      return inner.getConversation(identity, input);
    },
    listSessions: (identity, agentId) => inner.listSessions(identity, agentId),
    getOutput: (identity, input) => inner.getOutput(identity, input),
    ...(inner.getCurrentSessionId !== undefined
      ? { getCurrentSessionId: (agentId) => inner.getCurrentSessionId?.(agentId) ?? null }
      : {}),
    subscribeConversation: (agentId, afterSeq, signal) => inner.subscribeConversation(agentId, afterSeq, signal),
    capturePreSendWatermark: (agentId) => inner.capturePreSendWatermark(agentId),
    registerPendingOutboundMessage: (params) => { inner.registerPendingOutboundMessage(params); },
    untrackOutboundMessage: (agentId, messageId) => { inner.untrackOutboundMessage(agentId, messageId); },
    nudgeAfterSend: (agentId, preSendSessionId) => { inner.nudgeAfterSend(agentId, preSendSessionId); },
    trackOutboundMessage: (params) => { inner.trackOutboundMessage(params); },
    close: () => { inner.close(); },
  };
}

export function observeFileApproval(setup: FileAskSetup): FileAsk {
  const root = mkdtempSync(join(tmpdir(), "orca-file-approval-"));
  const file = join(root, `${SESSION_ID}.jsonl`);
  const lines = (rows: readonly Row[]): string => rows.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  let fault: RecordReadFault = setup.recordFault ?? "none";
  writeFileSync(file, fault === "terminal_fallback" ? CORRUPT_FALLBACK_LINES : lines(setup.rows), "utf8");
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const terminal = setup.terminal ?? terminalIn(CWD);

  const conversation = (boardService: BoardService): ConversationService => wrapRecordFault(createConversationService({
    boardService, herdrClient: HERDR, store, logger: createNoopLogger(), remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5, homeDir: HOME,
    sessionLocator: {
      locate: () => Promise.resolve({
        kind: "located",
        session: { provider: "claude_code", sessionId: SESSION_ID, filePath: file, fullFilePath: null, fileExists: true },
      }),
    },
  }), () => fault);

  const ask = observeHandStartedClaude({
    screens: setup.screens,
    statusText: setup.statusText ?? "Claude needs your permission",
    waitingKind: setup.waitingKind ?? "approval",
    conversation,
    terminalNow: () => terminal,
    homeDir: HOME,
    ...(setup.statusMs !== undefined ? { statusMs: setup.statusMs } : {}),
    ...(setup.logger !== undefined ? { logger: setup.logger } : {}),
    ...(setup.onStep !== undefined ? { onStep: setup.onStep } : {}),
    ...(setup.onReadLiveTerminal !== undefined ? { onReadLiveTerminal: setup.onReadLiveTerminal } : {}),
    ...(setup.onAfterKeys !== undefined ? { onAfterKeys: setup.onAfterKeys } : {}),
  });
  return {
    ...ask,
    record: (...rows) => { appendFileSync(file, lines(rows), "utf8"); },
    setRecordFault: (next) => {
      fault = next;
      if (next === "terminal_fallback") writeFileSync(file, CORRUPT_FALLBACK_LINES, "utf8");
    },
    close: () => { ask.close(); store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

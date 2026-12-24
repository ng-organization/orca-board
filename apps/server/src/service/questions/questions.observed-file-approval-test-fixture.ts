import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { HerdrTerminalSchema, type HerdrClientPort, type HerdrTerminal } from "../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import { PerMachineSerialQueue } from "../../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import type { BoardService } from "../board-service.ts";
import { createConversationService, type ConversationService } from "../conversation-service.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

// A hand-started Claude Code that waits on file changes. The board reads its record file with the real conversation
// service, so home paths are shortened, long inputs are cut and only a page of blocks comes back, as in production.
// The rows below have the shape Claude Code 2.1.356 writes: parallel calls are one row each, a background helper
// gets its result at once and reports later with a `<task-notification>`. Like the real records, message rows say which
// directory Claude Code was in, and queue rows do not.

export const HOME = "/home/dev";
export const CWD = `${HOME}/demo-repo`;
const SESSION_ID = ConversationSessionIdSchema.parse("sess-file-approval");

export type Row = Readonly<Record<string, unknown>>;

function row(type: string, rest: Row): Row {
  const where = type === "queue-operation" ? {} : { cwd: CWD };
  return { type, isSidechain: false, sessionId: SESSION_ID, timestamp: "2026-12-23T09:16:00.000Z", ...where, ...rest };
}

/** The rows as written while Claude Code was in another directory; rows that carry none stay without. */
export function writtenIn(directory: string, ...rows: readonly Row[]): readonly Row[] {
  return rows.map((entry) => ("cwd" in entry ? { ...entry, cwd: directory } : entry));
}

/** The rows with no directory on any of them. */
export function withoutDirectory(...rows: readonly Row[]): readonly Row[] {
  return rows.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "cwd")));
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

/** A helper started in the background: the call has its result, the helper is still at work. */
export function startedInBackground(id: string, helper: string): readonly Row[] {
  return [
    calls(id, "Agent", { description: "Check the docs", subagent_type: "general-purpose", prompt: "Check the docs." }),
    returned(id, { isAsync: true, status: "async_launched", agentId: helper, description: "Check the docs" }),
  ];
}

function notification(id: string, helper: string, status: string): string {
  return [
    "<task-notification>", `<task-id>${helper}</task-id>`, `<tool-use-id>${id}</tool-use-id>`,
    "<output-file>/var/tmp/demo-output</output-file>", `<status>${status}</status>`,
    `<summary>Agent "Check the docs" ${status}</summary>`, "</task-notification>",
  ].join("\n");
}

/** The report of an idle AI's background helper: it arrives as the next message. */
export function reportedAsMessage(id: string, helper: string, status = "completed"): Row {
  return row("user", { origin: { kind: "task-notification" }, message: { role: "user", content: notification(id, helper, status) } });
}

/** The report that arrives while the AI is busy: queued, then attached. */
export function reportedWhileBusy(id: string, helper: string, status = "completed"): readonly Row[] {
  const prompt = notification(id, helper, status);
  return [
    row("queue-operation", { operation: "enqueue", content: prompt }),
    row("attachment", { attachment: { type: "queued_command", commandMode: "task-notification", prompt, origin: { kind: "task-notification" } } }),
    row("queue-operation", { operation: "remove", content: prompt }),
  ];
}

export function terminalIn(cwd: string, foregroundCwd: string | null = cwd): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address: "t1", name: "hand-started", argv: ["claude"], cwd, state: "live", created_ms: 0, pid: 4242,
    foreground: foregroundCwd === null ? null : { pid: 4243, name: "claude", argv: ["claude"], cwd: foregroundCwd },
  });
}

export interface FileAsk extends ObservedAsk {
  /** The AI (or the owner in the terminal) wrote more into the record file. */
  record(...rows: readonly Row[]): void;
  /** From now on reading the records fails. */
  failRecords(): void;
  /** From now on reading the records never comes back. */
  hangRecords(): void;
  /** What herdr-core says about the terminal from now on. */
  setTerminal(terminal: HerdrTerminal | null): void;
}

export interface FileAskSetup {
  readonly rows: readonly Row[];
  /** What the terminal shows now, and after each answer it takes. */
  readonly screens: readonly string[];
  readonly terminal?: HerdrTerminal;
}

const unused = (): Promise<never> => Promise.reject(new Error("a local AI needs no herdr-core call here"));
const HERDR: HerdrClientPort = {
  start: () => Promise.resolve(), listTerminals: unused, listMachines: unused, execOnMachine: unused,
  isConnected: () => true, close: () => Promise.resolve(),
};

export function observeFileApproval(setup: FileAskSetup): FileAsk {
  const root = mkdtempSync(join(tmpdir(), "orca-file-approval-"));
  const file = join(root, `${SESSION_ID}.jsonl`);
  const lines = (rows: readonly Row[]): string => rows.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  writeFileSync(file, lines(setup.rows), "utf8");
  mkdirSync(join(root, SESSION_ID, "subagents"), { recursive: true });
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  let terminal: HerdrTerminal | null = setup.terminal ?? terminalIn(CWD);
  let read: "ok" | "fails" | "hangs" = "ok";

  const conversation = (boardService: BoardService): ConversationService => {
    const real = createConversationService({
      boardService, herdrClient: HERDR, store, logger: createNoopLogger(), remoteQueue: new PerMachineSerialQueue(),
      remoteExecTimeoutSeconds: 5, homeDir: HOME,
      sessionLocator: {
        locate: () => Promise.resolve({
          kind: "located",
          session: { provider: "claude_code", sessionId: SESSION_ID, filePath: file, fullFilePath: null, fileExists: true },
        }),
      },
    });
    return {
      getConversation: (identity, input) => {
        if (read === "fails") return Promise.reject(new Error("reading the record file timed out"));
        return read === "hangs" ? new Promise(() => undefined) : real.getConversation(identity, input);
      },
      listSessions: (identity, agentId) => real.listSessions(identity, agentId),
      getOutput: (identity, input) => real.getOutput(identity, input),
      subscribeConversation: (agentId, afterSeq, signal) => real.subscribeConversation(agentId, afterSeq, signal),
      capturePreSendWatermark: (agentId) => real.capturePreSendWatermark(agentId),
      registerPendingOutboundMessage: (params) => { real.registerPendingOutboundMessage(params); },
      untrackOutboundMessage: (agentId, messageId) => { real.untrackOutboundMessage(agentId, messageId); },
      nudgeAfterSend: (agentId, sessionId) => { real.nudgeAfterSend(agentId, sessionId); },
      trackOutboundMessage: (params) => { real.trackOutboundMessage(params); },
      close: () => { real.close(); },
    };
  };

  const ask = observeHandStartedClaude({
    screens: setup.screens, statusText: "Claude needs your permission", waitingKind: "approval",
    conversation, terminalNow: () => terminal, homeDir: HOME,
  });
  return {
    ...ask,
    record: (...rows) => { appendFileSync(file, lines(rows), "utf8"); },
    failRecords: () => { read = "fails"; },
    hangRecords: () => { read = "hangs"; },
    setTerminal: (next) => { terminal = next; },
    close: () => { ask.close(); store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

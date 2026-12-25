import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ConversationSessionIdSchema,
  parseJson,
} from "@orca-board/contract";
import { vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { HerdrTerminalSchema } from "./adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "./adapters/logger.ts";
import { bootWithBoardClock, mintBoardPairingCode } from "./board-browser-test-fixture.ts";
import { ClaudeAskTerminal, type ClaudeAskSpec } from "./board-observed-claude-ask-1058-terminal-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./testing/fake-herdr-server.ts";

// #1058 one hand-started Claude Code (no `orca run` hook) waiting on an AskUserQuestion, behind a fake herdr-core
// that draws and drives the real v2.1.326 picker (ClaudeAskTerminal). Every `hc connect` the backend opens relays to
// the same fake, so keys pressed on the dispatch connection change what the next `terminal.read` returns.
// The conversation file is found through an injected session locator the test can switch to failing the way the
// real one does under load (`ps` timing out) or to finding nothing; the backend logs into a recording logger.

export interface ManualClaudeSpec {
  readonly name: string;
  readonly firstUserMessage: string;
  readonly ask: ClaudeAskSpec;
}

export type LocateMode = "ok" | "ps_error" | "empty";

export interface RecordedOperation {
  readonly action: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface CoreCall {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface ManualClaudeBoard {
  readonly server: RunningServer;
  /** Credential of a paired board device (the only kind that may answer). */
  readonly boardToken: string;
  readonly terminal: ClaudeAskTerminal;
  calls(): readonly CoreCall[];
  setLocateMode(mode: LocateMode): void;
  /** Keys still reach herdr-core but the picker never reacts (a stuck terminal). */
  freezeTerminal(): void;
  /** Every `terminal.read` fails once any key was pressed. */
  failReadsAfterKeys(): void;
  /** `logger.operation` calls the backend made, in order. */
  operations(): readonly RecordedOperation[];
}

const AI_ADDRESS = "t1";
export const AI_AGENT_ID = "m1:t1";
export const AI_QUESTION_ID = "q:obs_m1_t1";
const AI_PID = 105_801;
const ParamsSchema = z.record(z.string(), z.unknown());

const rpcError = (code: number, kind: string): Error => Object.assign(new Error(kind), { code, data: { kind } });

function aimsAtAi(params: Readonly<Record<string, unknown>>): boolean {
  const target = params["terminal"];
  return typeof target === "string" && (target === AI_ADDRESS || target.endsWith(`/${AI_ADDRESS}`));
}

function conversationRows(spec: ManualClaudeSpec): readonly Record<string, unknown>[] {
  const question = { question: spec.ask.question, header: spec.ask.header, multiSelect: spec.ask.multiSelect, options: spec.ask.options };
  return [
    { type: "user", timestamp: "2026-12-20T11:40:01.000Z", message: { content: spec.firstUserMessage } },
    {
      type: "assistant", timestamp: "2026-12-20T11:40:03.000Z",
      message: { content: [{ type: "tool_use", id: "toolu_1058_ask", name: "AskUserQuestion", input: { questions: [question] } }] },
    },
  ];
}

function switchableLocator(filePath: string, workDir: string, mode: { current: LocateMode }): SessionLocatorPort {
  const located = {
    kind: "located" as const,
    session: { provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse("sess-1058-t1"), filePath, fullFilePath: null, fileExists: true },
  };
  const meta = {
    provider: "claude_code" as const,
    matchedPid: AI_PID,
    startTimeTicks: null,
    sessionFilePath: filePath,
    fallbackCwd: workDir,
  };
  const locateWithMeta: NonNullable<SessionLocatorPort["locateWithMeta"]> = (target) => {
    if (mode.current === "ps_error") return Promise.reject(new Error("ps -eo pid=,ppid=,comm= timed out"));
    if (mode.current === "empty" || target.rootPid !== AI_PID) {
      return Promise.resolve({ result: { kind: "empty" }, meta: null });
    }
    return Promise.resolve({ result: located, meta });
  };
  return {
    locate: async (target) => (await locateWithMeta(target)).result,
    locateWithMeta,
    recheckCached: () =>
      Promise.resolve(mode.current === "ok" ? { kind: "unchanged" } : { kind: "invalidated" }),
  };
}

async function startFakeClaudeCore(workDir: string, spec: ManualClaudeSpec, terminal: ClaudeAskTerminal) {
  const flags = { frozen: false, failReads: false, pressed: false };
  const createdMs = Date.parse("2026-12-20T11:40:00.000Z");
  const status = HerdrTerminalSchema.shape.status.parse({ state: "blocked", kind: "question", app: "claude-code", msg: "Claude has a question" }) ?? null;
  const handle = await startFakeHerdrServer({
    matchTerminalByName: true,
    stripAttachMachinePrefix: true,
    terminals: [{
      address: AI_ADDRESS, name: spec.name, argv: ["claude"], cwd: workDir, createdMs, statusMs: createdMs + 30_000, turn: 1,
      reported: true, pid: AI_PID, status, foreground: { pid: AI_PID, name: "claude", argv: ["claude"], cwd: workDir }, screen: terminal.render(),
    }],
    handlers: {
      "terminal.read": (raw) => {
        if (!aimsAtAi(ParamsSchema.parse(raw))) throw rpcError(-32000, "not_found");
        if (flags.failReads && flags.pressed) throw rpcError(-32000, "read_failed");
        return { text: terminal.render(), complete: true, how: "screen", why: null };
      },
      "terminal.send": () => ({ started: true, status: "working", turn: 2 }),
      "terminal.keys": (raw) => {
        const params = ParamsSchema.parse(raw);
        const keys = z.array(z.string()).min(1).safeParse(params["keys"]);
        if (!aimsAtAi(params) || !keys.success) throw rpcError(-32602, "invalid_params");
        flags.pressed = true;
        if (!flags.frozen) for (const key of keys.data) terminal.press(key);
        return { status: terminal.outcome() === null ? "blocked" : "working", turn: 2 };
      },
    },
  });
  return { handle, flags };
}

async function pairBoardDevice(server: RunningServer): Promise<string> {
  const code = await mintBoardPairingCode(server);
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/pairing/exchange`, {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, "content-type": "application/json" },
    body: JSON.stringify({ kind: "one_time_code", code }),
  });
  return parseJson(await res.text(), z.object({ token: z.string() })).token;
}

function recordingLogger(sink: RecordedOperation[]): ServerLogger {
  return { ...createNoopLogger(), operation: (action, fields) => { sink.push({ action, fields: fields ?? {} }); } };
}

/**
 * Starts an isolated backend (temporary ORCA_HOME, its own HC_SESSION and XDG dirs) on the fake herdr-core with this
 * one hand-started Claude Code, hands it over and removes everything afterwards. `boardDistDir` is a built board, or
 * "" when the test only talks HTTP.
 */
export async function withManualClaude(
  spec: ManualClaudeSpec,
  options: { readonly boardDistDir: string; readonly locateMode?: LocateMode },
  run: (board: ManualClaudeBoard) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-claude-ask-1058-"));
  let core: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    const workDir = join(rootDir, "demo-repo");
    mkdirSync(workDir, { recursive: true });
    const filePath = join(rootDir, "sess-1058-t1.jsonl");
    writeFileSync(filePath, conversationRows(spec).map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
    const terminal = new ClaudeAskTerminal(spec.ask);
    const fake = await startFakeClaudeCore(workDir, spec, terminal);
    core = fake.handle;
    const mode = { current: options.locateMode ?? "ok" };
    const ops: RecordedOperation[] = [];
    const env = {
      ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fake.handle.hcBin, HC_SESSION: "isolated-claude-ask-1058",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
    };
    server = await bootWithBoardClock((now) => startServer({
      boardDistDir: options.boardDistDir, configOptions: { env }, sessionLocator: switchableLocator(filePath, workDir, mode), logger: recordingLogger(ops), now,
    }));
    const handle = fake.handle;
    await run({
      server, boardToken: await pairBoardDevice(server), terminal,
      calls: () => handle.getCalls().map((c) => ({ method: c.method, params: ParamsSchema.catch({}).parse(c.params) })),
      setLocateMode: (next) => { mode.current = next; },
      freezeTerminal: () => { fake.flags.frozen = true; },
      failReadsAfterKeys: () => { fake.flags.failReads = true; },
      operations: () => [...ops],
    });
  } finally {
    if (server !== null) await server.stop();
    await core?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

export interface KeyTrail {
  /** `terminal.read` of the AI's terminal after the mark and before its first `terminal.keys` (all, if none). */
  readonly readsBeforeKeys: number;
  /** Number of `terminal.keys` calls to the AI's terminal after the mark. */
  readonly keyCalls: number;
  /** Every key sent to the AI's terminal after the mark, in order. */
  readonly keys: readonly string[];
  /** `terminal.read` of the AI's terminal after its last `terminal.keys`. */
  readonly readsAfterKeys: number;
  /** `terminal.send` (typed text) calls after the mark. */
  readonly textSends: number;
}

/** What the backend did to the AI's terminal from call index `mark` on. */
export function keyTrailSince(calls: readonly CoreCall[], mark: number): KeyTrail {
  const later = calls.slice(mark).filter((c) => aimsAtAi(c.params) || c.method === "terminal.send");
  const keyAt = later.flatMap((c, i) => (c.method === "terminal.keys" ? [i] : []));
  const first = keyAt[0] ?? later.length;
  const last = keyAt.at(-1);
  const reads = (from: number, to: number): number => later.slice(from, to).filter((c) => c.method === "terminal.read").length;
  return {
    readsBeforeKeys: reads(0, first),
    keyCalls: keyAt.length,
    keys: keyAt.flatMap((i) => z.array(z.string()).catch([]).parse(later[i]?.params["keys"])),
    readsAfterKeys: last === undefined ? 0 : reads(last + 1, later.length),
    textSends: later.filter((c) => c.method === "terminal.send").length,
  };
}

export interface QuestionsReply {
  readonly status: number;
  readonly questions: readonly { readonly id: string; readonly agentId: string | null; readonly kind: string; readonly answerableOnBoard: boolean }[];
}

/** Waits until the backend lists the AI's question as an AskUserQuestion the board may answer. */
export async function waitForAnswerableAsk(server: RunningServer): Promise<string> {
  return vi.waitFor(async () => {
    const hit = (await getQuestions(server)).questions.find((q) => q.agentId === AI_AGENT_ID);
    if (hit?.kind !== "ask_user" || !hit.answerableOnBoard) throw new Error(`the AI's question is not an answerable ask_user yet: ${JSON.stringify(hit ?? null)}`);
    return hit.id;
  }, { timeout: 5_000, interval: 100 });
}

/** Waits until the picker closed and the backend read the screen again after its last key; returns the trail. */
export async function waitForSettledTrail(board: ManualClaudeBoard, mark: number): Promise<KeyTrail> {
  return vi.waitFor(() => {
    const trail = keyTrailSince(board.calls(), mark);
    if (board.terminal.outcome() === null || trail.readsAfterKeys === 0) throw new Error("the terminal has not settled yet");
    return trail;
  }, { timeout: 5_000, interval: 50 });
}

/** `GET /questions` as the board polls it, with whatever status the backend answers. */
export async function getQuestions(server: RunningServer): Promise<QuestionsReply> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/questions`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  const body = parseJson(await res.text(), z.unknown());
  const listed = z.object({
    questions: z.array(z.object({ id: z.string(), agentId: z.string().nullable(), kind: z.string(), answerableOnBoard: z.boolean() })),
  }).safeParse(body);
  return { status: res.status, questions: listed.success ? listed.data.questions : [] };
}

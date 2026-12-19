import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ConversationSessionIdSchema,
  parseJson,
} from "@orca-board/contract";
import { build as viteBuild } from "vite";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcHelloWireResult } from "./adapters/herdr-hello-test-fixture.ts";
import { bootWithBoardClock, mintBoardPairingCode } from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #764 fake herdr-core for AIs started by hand (no hook). Every `hc connect` process the backend opens (the
// read-only client and the dispatch port alike) shares one state file, so keys pressed on one connection change
// what the next screen read on another connection returns.
// - `terminal.read {terminal, lines?}`: the terminal's screen, drawn from its current prompt.
// - `terminal.keys {terminal, keys}` (the real herdr-core params, checked like herdr-core does) drives a select
//   prompt the way Claude Code does: up/down move the cursor, enter takes the option under it, a digit takes that
//   numbered option, esc cancels. Taking an option records it and swaps the screen for the prompt's "after" text.
//   Any other key, or any key pressed while no prompt is open, is kept as a stray key.
// - `terminal.send {terminal, text}` (pasting text) is answered and its text kept as typed text.
// - every request is appended to a call log in arrival order.

export interface PromptOption {
  readonly label: string;
  readonly description?: string;
  readonly freeText?: boolean;
}

export interface SelectScreen {
  readonly kind: "select";
  readonly above: readonly string[];
  readonly options: readonly PromptOption[];
  readonly below: readonly string[];
  readonly cursor: number;
  readonly showCursor: boolean;
  readonly indent: string;
  /** Screen once an option is taken; every "{label}" becomes the label taken. */
  readonly after: string;
  readonly afterCancel: string;
}

export type ScreenSpec = SelectScreen | { readonly kind: "text"; readonly text: string };

export interface FakeAiSpec {
  readonly address: string;
  readonly name: string;
  readonly pid: number;
  readonly status: Readonly<Record<string, string>>;
  /** Claude Code conversation records (JSONL rows); null when the AI has no conversation file. */
  readonly conversation: readonly Record<string, unknown>[] | null;
  readonly screen: ScreenSpec;
}

export interface CoreCall {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

const OutcomeSchema = z.object({
  index: z.number().optional(),
  label: z.string().optional(),
  freeText: z.boolean().optional(),
  cancelled: z.boolean().optional(),
});
type PromptOutcome = z.infer<typeof OutcomeSchema>;

const StateSchema = z.object({
  terminals: z.array(z.record(z.string(), z.unknown())),
  screens: z.record(z.string(), z.unknown()),
  outcomes: z.record(z.string(), OutcomeSchema.nullable()),
  stray: z.record(z.string(), z.array(z.string())),
  typed: z.record(z.string(), z.array(z.string())),
});
type CoreState = z.infer<typeof StateSchema>;

const CORE_RUNTIME = String.raw`
const load = () => JSON.parse(readFileSync(STATE_PATH, "utf8"));
const save = (state) => { writeFileSync(STATE_PATH + ".tmp", JSON.stringify(state)); renameSync(STATE_PATH + ".tmp", STATE_PATH); };
const fail = (code, message) => Object.assign(new Error(message), { rpc: { code, message, data: { kind: message } } });
const render = (s) => {
  if (s.kind === "text") return s.text;
  const rows = s.options.flatMap((o, i) => {
    const row = s.indent + (s.showCursor && i === s.cursor ? "❯ " : "  ") + String(i + 1) + ". " + o.label;
    return o.description === undefined ? [row] : [row, s.indent + "     " + o.description];
  });
  return [...s.above, ...rows, ...s.below].join("\n");
};
const take = (state, at, s, index) => {
  const o = s.options[index];
  state.outcomes[at] = { index, label: o.label, freeText: o.freeText === true };
  state.screens[at] = { kind: "text", text: s.after.split("{label}").join(o.label) };
};
const press = (state, at, raw) => {
  const key = String(raw).toLowerCase();
  const s = state.screens[at];
  const last = s.kind === "select" ? s.options.length - 1 : -1;
  const digit = /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
  if (last < 0) state.stray[at].push(key);
  else if (key === "up") s.cursor = Math.max(0, s.cursor - 1);
  else if (key === "down") s.cursor = Math.min(last, s.cursor + 1);
  else if (key === "enter" || key === "return") take(state, at, s, s.cursor);
  else if (digit >= 0 && digit <= last) take(state, at, s, digit);
  else if (key === "esc" || key === "escape") {
    state.outcomes[at] = { cancelled: true };
    state.screens[at] = { kind: "text", text: s.afterCancel };
  } else state.stray[at].push(key);
};
const resolveTerminal = (state, p) => {
  if (typeof p.terminal !== "string") throw fail(-32602, "invalid_params");
  const hit = state.terminals.find((t) => t.address === p.terminal || t.name === p.terminal || p.terminal.endsWith("/" + t.address));
  if (hit === undefined) throw fail(-32000, "not_found");
  return hit.address;
};
const terminalCall = (state, method, p) => {
  const at = resolveTerminal(state, p);
  if (method === "terminal.read") return { text: render(state.screens[at]), complete: true, how: "screen", why: null };
  if (method === "terminal.send") {
    state.typed[at].push(String(p.text));
    save(state);
    return { started: true, status: "working", turn: 2 };
  }
  if (!Array.isArray(p.keys) || p.keys.length === 0 || p.keys.some((k) => typeof k !== "string")) throw fail(-32602, "invalid_params");
  for (const key of p.keys) press(state, at, key);
  save(state);
  return { status: state.outcomes[at] === null ? "blocked" : "working", turn: 2 };
};
const handle = (method, p) => {
  const state = load();
  if (method === "hello") return HELLO;
  if (method === "events.subscribe") return { seq: 1, terminals: state.terminals };
  if (method === "terminal.list") return { terminals: state.terminals, hidden_finished: 0, machines: [] };
  if (method === "machine.list") return { machines: [] };
  if (["terminal.read", "terminal.keys", "terminal.send"].includes(method)) return terminalCall(state, method, p);
  throw fail(-32601, "unknown_method");
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const req = JSON.parse(line);
  appendFileSync(LOG_PATH, JSON.stringify({ method: req.method, params: req.params ?? {} }) + "\n");
  if (req.id === undefined) return;
  let body;
  try { body = { result: handle(req.method, req.params ?? {}) }; } catch (err) { body = { error: err.rpc ?? { code: -32603, message: String(err) } }; }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body }) + "\n");
});
`;

export interface FakeCore {
  readonly bin: string;
  calls(): readonly CoreCall[];
  setScreen(address: string, screen: ScreenSpec): void;
  outcome(address: string): PromptOutcome | null;
  strayKeys(address: string): readonly string[];
  typedText(address: string): readonly string[];
}

function terminalRecord(ai: FakeAiSpec, workDir: string, order: number): Record<string, unknown> {
  const createdMs = Date.parse("2026-12-18T08:00:00.000Z") + order * 1_000;
  const foreground = { pid: ai.pid, name: "claude", argv: ["claude"], cwd: workDir };
  return {
    address: ai.address, name: ai.name, labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    title: "", turn: 1, reported: true, pid: ai.pid, status: ai.status, foreground,
    created_ms: createdMs, status_ms: createdMs + 120_000,
  };
}

function startFakeCore(rootDir: string, workDir: string, ais: readonly FakeAiSpec[]): FakeCore {
  const statePath = join(rootDir, "fake-core-state.json");
  const logPath = join(rootDir, "fake-core-calls.jsonl");
  const byAddress = (fill: (ai: FakeAiSpec) => unknown): Record<string, unknown> =>
    Object.fromEntries(ais.map((ai) => [ai.address, fill(ai)]));
  const initial = {
    terminals: ais.map((ai, order) => terminalRecord(ai, workDir, order)),
    screens: byAddress((ai) => ai.screen), outcomes: byAddress(() => null), stray: byAddress(() => []), typed: byAddress(() => []),
  };
  writeFileSync(statePath, JSON.stringify(initial), "utf8");
  writeFileSync(logPath, "", "utf8");
  const bin = join(rootDir, "fake-hc-observed-keys-764");
  const hello = fakeHcHelloWireResult({ framed: false, methods: ["hello", "events.subscribe", "terminal.list", "machine.list", "terminal.read", "terminal.keys", "terminal.send"] });
  const header = [
    "#!/usr/bin/env node",
    'import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    `const STATE_PATH = ${JSON.stringify(statePath)};`,
    `const LOG_PATH = ${JSON.stringify(logPath)};`,
    `const HELLO = ${JSON.stringify(hello)};`,
  ];
  writeFileSync(bin, `${header.join("\n")}\n${CORE_RUNTIME}`, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  const read = (): CoreState => parseJson(readFileSync(statePath, "utf8"), StateSchema);
  return {
    bin,
    calls: () => readFileSync(logPath, "utf8").split("\n").filter((row) => row.trim() !== "").map((row) =>
      parseJson(row, z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }))),
    setScreen: (address, screen) => {
      const state = read();
      writeFileSync(statePath, JSON.stringify({ ...state, screens: { ...state.screens, [address]: screen } }), "utf8");
    },
    outcome: (address) => read().outcomes[address] ?? null,
    strayKeys: (address) => read().stray[address] ?? [],
    typedText: (address) => read().typed[address] ?? [],
  };
}

function writeConversations(rootDir: string, ais: readonly FakeAiSpec[]): SessionLocatorPort {
  const sessions = new Map<number, { readonly sessionId: string; readonly filePath: string }>();
  for (const ai of ais) {
    if (ai.conversation === null) continue;
    const sessionId = `sess-764-${ai.address}`;
    const filePath = join(rootDir, `${sessionId}.jsonl`);
    writeFileSync(filePath, ai.conversation.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
    sessions.set(ai.pid, { sessionId, filePath });
  }
  return {
    locate: (target) => {
      const hit = target.rootPid === null ? undefined : sessions.get(target.rootPid);
      return Promise.resolve(hit === undefined ? { kind: "empty" } : {
        kind: "located",
        session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(hit.sessionId), filePath: hit.filePath, fullFilePath: null, fileExists: true },
      });
    },
  };
}

export interface ApiReply {
  readonly status: number;
  readonly body: unknown;
}

/** One backend call over HTTP, the way the board and the CLI send it. */
async function callApi(server: RunningServer, token: string | null, method: "GET" | "POST", path: string, body?: unknown): Promise<ApiReply> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, {
    method,
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : parseJson(text, z.unknown()) };
}

const ListedQuestionSchema = z.object({
  id: z.string(), agentId: z.string().nullable(), kind: z.string(), source: z.string(), answerableOnBoard: z.boolean(),
});
export type ListedQuestion = z.infer<typeof ListedQuestionSchema>;

/** The pending questions the backend lists right now (`GET /questions`). */
export async function listQuestions(server: RunningServer, token: string): Promise<readonly ListedQuestion[]> {
  const reply = await callApi(server, token, "GET", "/questions");
  if (reply.status !== 200) throw new Error(`listing questions failed with status ${String(reply.status)}`);
  return z.object({ questions: z.array(ListedQuestionSchema) }).parse(reply.body).questions;
}

/** Answers one question (`POST /questions/{id}/answer`) with the body the board sends. */
export function postAnswer(server: RunningServer, token: string, questionId: string, answer: unknown): Promise<ApiReply> {
  return callApi(server, token, "POST", `/questions/${encodeURIComponent(questionId)}/answer`, { answer });
}

/** Pairs a board device the way the board page does and returns its credential. */
async function pairBoardDevice(server: RunningServer): Promise<string> {
  const code = await mintBoardPairingCode(server);
  const reply = await callApi(server, null, "POST", "/pairing/exchange", { kind: "one_time_code", code });
  return z.object({ token: z.string() }).parse(reply.body).token;
}

/** Builds the board once into a fresh folder under `rootDir` and returns that folder. */
export async function buildBoardInto(rootDir: string): Promise<string> {
  const outDir = join(rootDir, "board-dist");
  await viteBuild({ root: resolve(import.meta.dirname, "../../board"), logLevel: "silent", build: { outDir, emptyOutDir: true } });
  return outDir;
}

export interface ObservedBoard {
  readonly server: RunningServer;
  readonly core: FakeCore;
  /** Credential of a paired board device (the only one that may answer). */
  readonly boardToken: string;
}

/**
 * Starts an isolated backend on the fake herdr-core with these AIs (all local, machine m1, one project) and
 * hands it over; `boardDistDir` is a built board, or "" when the test only talks HTTP. Removed afterwards.
 */
export async function withObservedBoard(
  ais: readonly FakeAiSpec[],
  boardDistDir: string,
  run: (board: ObservedBoard) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-observed-keys-764-"));
  let server: RunningServer | null = null;
  try {
    const workDir = join(rootDir, "demo-repo");
    mkdirSync(workDir, { recursive: true });
    const core = startFakeCore(rootDir, workDir, ais);
    const env = {
      ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.bin, HC_SESSION: "isolated-observed-keys-764",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
    };
    const sessionLocator = writeConversations(rootDir, ais);
    const running = await bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator, now }));
    server = running;
    await run({ server: running, core, boardToken: await pairBoardDevice(running) });
  } finally {
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

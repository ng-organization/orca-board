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
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { HerdrTerminalSchema } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  type ResolvedBoardDist,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// #764 fake herdr-core for AIs started by hand (no hook). Every `hc connect` process the backend opens (the
// read-only client and the dispatch port alike) relays over TCP to the shared FakeHerdrServer instance, so keys
// pressed on one connection change what the next screen read on another connection returns.
// - `terminal.get {terminal}`: the terminal's live status (`status.msg`, `status_ms`, `cwd`, `state`), served in both
//   line-delimited and framed modes by FakeHerdrServer.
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
  readonly statusMs?: number;
  /** Claude Code conversation records (JSONL rows); null when the AI has no conversation file. */
  readonly conversation: readonly Record<string, unknown>[] | null;
  readonly screen: ScreenSpec;
}

export interface CoreCall {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

interface PromptOutcome {
  readonly index?: number;
  readonly label?: string;
  readonly freeText?: boolean;
  readonly cancelled?: boolean;
}

type MutableScreen =
  | { readonly kind: "text"; readonly text: string }
  | (Omit<SelectScreen, "cursor"> & { cursor: number });

const ParamsRecordSchema = z.record(z.string(), z.unknown());
const StatusParseSchema = HerdrTerminalSchema.shape.status;

export interface FakeCore {
  readonly bin: string;
  calls(): readonly CoreCall[];
  setScreen(address: string, screen: ScreenSpec): void;
  outcome(address: string): PromptOutcome | null;
  strayKeys(address: string): readonly string[];
  typedText(address: string): readonly string[];
  /** The screen text of this AI's terminal right now. */
  screenText(address: string): string;
}

function cloneScreen(spec: ScreenSpec): MutableScreen {
  return spec.kind === "text" ? { ...spec } : { ...spec, cursor: spec.cursor };
}

function renderScreen(s: MutableScreen): string {
  if (s.kind === "text") return s.text;
  const rows = s.options.flatMap((o, i) => {
    const prefix = s.showCursor && i === s.cursor ? "\u276f " : "  ";
    const row = `${s.indent}${prefix}${String(i + 1)}. ${o.label}`;
    return o.description === undefined ? [row] : [row, `${s.indent}     ${o.description}`];
  });
  return [...s.above, ...rows, ...s.below].join("\n");
}

function rpcFail(code: number, message: string): Error {
  return Object.assign(new Error(message), { code, data: { kind: message } });
}

function resolveAiAddress(ais: readonly FakeAiSpec[], rawParams: unknown): { readonly address: string; readonly params: Record<string, unknown> } {
  const params = ParamsRecordSchema.safeParse(rawParams);
  const record = params.success ? params.data : {};
  const target = record["terminal"];
  if (typeof target !== "string") throw rpcFail(-32602, "invalid_params");
  const hit = ais.find((ai) => ai.address === target || ai.name === target || target.endsWith(`/${ai.address}`));
  if (hit === undefined) throw rpcFail(-32000, "not_found");
  return { address: hit.address, params: record };
}

function toAiTerminalSpec(ai: FakeAiSpec, workDir: string, order: number, screenText: string): FakeHerdrTerminalSpec {
  const createdMs = Date.parse("2026-12-18T08:00:00.000Z") + order * 1_000;
  return {
    address: ai.address,
    name: ai.name,
    argv: ["claude"],
    cwd: workDir,
    createdMs,
    statusMs: ai.statusMs ?? createdMs + 120_000,
    turn: 1,
    reported: true,
    pid: ai.pid,
    status: StatusParseSchema.parse(ai.status) ?? null,
    foreground: { pid: ai.pid, name: "claude", argv: ["claude"], cwd: workDir },
    screen: screenText,
  };
}

interface ObservedRuntimeState {
  readonly screens: Map<string, MutableScreen>;
  readonly outcomes: Map<string, PromptOutcome | null>;
  readonly stray: Map<string, string[]>;
  readonly typed: Map<string, string[]>;
}

function pressKeyOnState(st: ObservedRuntimeState, address: string, rawKey: string): void {
  const key = rawKey.toLowerCase();
  const s = st.screens.get(address);
  if (s === undefined) return;
  const last = s.kind === "select" ? s.options.length - 1 : -1;
  const digit = /^[1-9]$/u.test(key) ? Number(key) - 1 : -1;
  const take = (sel: Omit<SelectScreen, "cursor"> & { cursor: number }, idx: number): void => {
    const opt = sel.options[idx];
    if (opt === undefined) return;
    st.outcomes.set(address, { index: idx, label: opt.label, freeText: opt.freeText === true });
    st.screens.set(address, { kind: "text", text: sel.after.split("{label}").join(opt.label) });
  };
  if (s.kind !== "select" || last < 0) st.stray.get(address)?.push(key);
  else if (key === "up") s.cursor = Math.max(0, s.cursor - 1);
  else if (key === "down") s.cursor = Math.min(last, s.cursor + 1);
  else if (key === "enter" || key === "return") take(s, s.cursor);
  else if (digit >= 0 && digit <= last) take(s, digit);
  else if (key === "esc" || key === "escape") {
    st.outcomes.set(address, { cancelled: true });
    st.screens.set(address, { kind: "text", text: s.afterCancel });
  } else st.stray.get(address)?.push(key);
}

async function startFakeCore(workDir: string, ais: readonly FakeAiSpec[]): Promise<{ readonly core: FakeCore; readonly handle: FakeHerdrServerHandle }> {
  const st: ObservedRuntimeState = {
    screens: new Map(ais.map((ai) => [ai.address, cloneScreen(ai.screen)])),
    outcomes: new Map(ais.map((ai) => [ai.address, null])),
    stray: new Map(ais.map((ai) => [ai.address, []])),
    typed: new Map(ais.map((ai) => [ai.address, []])),
  };
  const handle = await startFakeHerdrServer({
    framed: true,
    matchTerminalByName: true,
    stripAttachMachinePrefix: true,
    terminals: ais.map((ai, order) => toAiTerminalSpec(ai, workDir, order, renderScreen(cloneScreen(ai.screen)))),
    handlers: {
      "terminal.read": (raw) => {
        const { address } = resolveAiAddress(ais, raw);
        const s = st.screens.get(address) ?? { kind: "text" as const, text: "" };
        return { text: renderScreen(s), complete: true, how: "screen", why: null };
      },
      "terminal.send": (raw) => {
        const { address, params } = resolveAiAddress(ais, raw);
        st.typed.get(address)?.push(String(params["text"]));
        return { started: true, status: "working", turn: 2 };
      },
      "terminal.keys": (raw) => {
        const { address, params } = resolveAiAddress(ais, raw);
        const keys = params["keys"];
        if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k): k is string => typeof k === "string")) {
          throw rpcFail(-32602, "invalid_params");
        }
        for (const key of keys) pressKeyOnState(st, address, key);
        return { status: (st.outcomes.get(address) ?? null) === null ? "blocked" : "working", turn: 2 };
      },
    },
  });
  const core: FakeCore = {
    bin: handle.hcBin,
    calls: () => handle.getCalls().map((c) => {
      const parsed = ParamsRecordSchema.safeParse(c.params);
      return { method: c.method, params: parsed.success ? parsed.data : {} };
    }),
    setScreen: (address, screen) => { st.screens.set(address, cloneScreen(screen)); },
    outcome: (address) => st.outcomes.get(address) ?? null,
    strayKeys: (address) => [...(st.stray.get(address) ?? [])],
    typedText: (address) => [...(st.typed.get(address) ?? [])],
    screenText: (address) => renderScreen(st.screens.get(address) ?? { kind: "text", text: "" }),
  };
  return { core, handle };
}

const conversationFileIn = (rootDir: string, address: string): string => join(rootDir, `sess-764-${address}.jsonl`);

function writeConversations(rootDir: string, ais: readonly FakeAiSpec[]): SessionLocatorPort {
  const sessions = new Map<number, { readonly sessionId: string; readonly filePath: string }>();
  for (const ai of ais) {
    if (ai.conversation === null) continue;
    const sessionId = `sess-764-${ai.address}`;
    const filePath = conversationFileIn(rootDir, ai.address);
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

/** Resolves the prebuilt board dist (or builds a disposable fallback dist when unset). */
export function resolveObservedBoardDist(): Promise<ResolvedBoardDist> {
  return resolvePrebuiltBoardDist();
}

export interface ObservedBoard {
  readonly server: RunningServer;
  readonly core: FakeCore;
  /** Credential of a paired board device (the only one that may answer). */
  readonly boardToken: string;
  /** The fake herdr-core itself, for a test that changes an AI's status midway. */
  readonly herdr: FakeHerdrServerHandle;
  /** This AI's conversation file, for a test that lets the AI write more of it. */
  conversationFile(address: string): string;
}

/**
 * Starts an isolated backend on the fake herdr-core with these AIs (all local, machine m1, one project) and
 * hands it over; `boardDistDir` is a built board, or "" when the test only talks HTTP. Removed afterwards.
 */
export async function withObservedBoard(
  ais: readonly FakeAiSpec[],
  boardDistDir: string,
  run: (board: ObservedBoard) => Promise<void>,
  options?: { readonly homeDir?: string },
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-observed-keys-764-"));
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    const workDir = join(rootDir, "demo-repo");
    mkdirSync(workDir, { recursive: true });
    const started = await startFakeCore(workDir, ais);
    fakeHerdr = started.handle;
    const homeOpt = options?.homeDir !== undefined ? { homeDir: options.homeDir } : {};
    const env = {
      ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: started.core.bin, HC_SESSION: "isolated-observed-keys-764",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      ...(options?.homeDir !== undefined ? { HOME: options.homeDir } : {}),
    };
    const sessionLocator = writeConversations(rootDir, ais);
    const running = await bootWithBoardClock((now) =>
      startServer({
        boardDistDir,
        configOptions: { env, ...homeOpt },
        sessionLocator,
        now,
      }),
    );
    server = running;
    await run({
      server: running, core: started.core, boardToken: await pairBoardDevice(running),
      herdr: started.handle, conversationFile: (address) => conversationFileIn(rootDir, address),
    });
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

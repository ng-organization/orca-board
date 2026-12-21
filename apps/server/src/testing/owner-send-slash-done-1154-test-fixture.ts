import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { fakeHcExecWireResult, type FakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { listAgentIds } from "../agent-slash-commands-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { promptText, type TerminalInput } from "../owner-send-slash-command-test-fixture.ts";
import { attachFakeHerdrCleanup, startFakeHerdrServer, type FakeHerdrServerHandle, type FakeHerdrTerminalSpec } from "./fake-herdr-server.ts";

// #1154 fixture: the owner sends from the board while one Claude Code terminal (t1) is in a herdr-core state the test
// picks, and the test may change that state in the middle of a send. One isolated backend (ORCA_HOME, HC_SESSION and
// XDG paths in a temporary folder) over the in-process fake herdr-core. The fake terminal behaves like real herdr-core:
// - `terminal.send {terminal, text, if?}` is a paste (the terminal gets the text, then Enter). With `if`, herdr-core
//   types only when the status is exactly that value (`hc send --help`: "Only type if the status is exactly this
//   [possible values: idle, working]"); otherwise the call fails with kind `status_mismatch` and nothing is typed.
//   A send while the program is blocked fails with kind `blocked` (real `hc send` needs --force for that).
// - `terminal.keys {terminal, keys}` presses keys: each key is one printable ASCII character or a named key
//   (`space`, `enter`, `backspace`, `ctrl+c` ...); anything else fails the whole call and nothing is pressed.
// - input frames on a `terminal.attach` channel are raw bytes typed into the terminal.
// - `machine.exec` answers the Claude Code slash-command probe (an `initialize` control request on stdin) with
//   /compact and /clear; every other exec exits 0 with no output.

export type HerdrCoreState = HerdrStatus["state"];

/**
 * Every value herdr-core reports in `terminal.status.state` (HerdrStatusSchema in adapters/herdr-types.ts) and what it
 * means for a Claude Code terminal (ADR 0013, `hc wait --help`, `hc get` on a Claude terminal that just answered).
 * A Record over the whole union, so a new herdr-core state breaks the typecheck until someone decides what it means.
 */
export const HERDR_CORE_STATE_MEANINGS: Readonly<Record<HerdrCoreState, string>> = {
  idle: "at its prompt waiting for input with no finished turn to show, e.g. right after start-up",
  done: "finished a turn and is back at its prompt waiting for input; Claude Code reports this right after it answers (board: new_reply until the owner reads that turn, then idle)",
  working: "running a turn; typed input would land in the middle of its work",
  blocked: "a dialog waits for the owner (kind permission / question / auth); board: waiting",
  error: "the program reported an error; board: error",
};

const CLAUDE = { address: "t1", name: "claude-1154" } as const;
const PROBE_ANSWER = [
  { name: "compact", description: "Clear history but keep a summary in context", argumentHint: "<instructions>", aliases: [], builtin: true },
  { name: "clear", description: "Clear conversation history and free up context", argumentHint: null, aliases: ["reset", "new"], builtin: true },
] as const;
const KEY_RE = /^(?:(?:ctrl|alt|shift|meta)\+)*(?:[\x20-\x7e]|enter|return|space|tab|esc|escape|backspace|delete|up|down|left|right|home|end|f(?:[1-9]|1[0-2]))$/iu;
const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

const PasteParams = z.object({ terminal: z.string(), text: z.string(), if: z.string().optional() });
const KeyParams = z.object({ terminal: z.string(), keys: z.array(z.string()) });
const ExecParams = z.object({ input: z.string().optional() });
const InitializeRequest = z.object({
  type: z.literal("control_request"), request_id: z.string(), request: z.object({ subtype: z.literal("initialize") }),
});
const AgentList = z.object({ projects: z.array(z.object({ agents: z.array(z.object({ id: z.string(), status: z.string() })) })) });

/** A `terminal.send` herdr-core refused because of its `if` condition, and the status the terminal had then. */
interface RefusedSend {
  readonly if: string;
  readonly state: HerdrCoreState;
}

interface HttpReply {
  readonly status: number;
  readonly body: string;
}

type Hook = () => Promise<void>;

class FakeClaudeTerminal {
  state: HerdrCoreState;
  readonly inputs: TerminalInput[] = [];
  readonly refusedSends: RefusedSend[] = [];
  readonly refusedKeys: (readonly string[])[] = [];
  failingPaste: Hook | null = null;
  probeHook: Hook | null = null;

  constructor(state: HerdrCoreState) {
    this.state = state;
  }
}

function herdrFailure(kind: string, code = -32000): Error {
  return Object.assign(new Error(kind), { code, data: { kind } });
}

function statusOf(state: HerdrCoreState): HerdrStatus {
  return state === "blocked" ? { state, app: "claude-code", kind: "permission" } : { state, app: "claude-code" };
}

async function paste(term: FakeClaudeTerminal, raw: unknown): Promise<unknown> {
  const params = PasteParams.parse(raw);
  if (params.terminal !== CLAUDE.address) throw herdrFailure("not_found");
  if (params.if !== undefined && params.if !== term.state) {
    term.refusedSends.push({ if: params.if, state: term.state });
    throw params.if === "idle" || params.if === "working" ? herdrFailure("status_mismatch") : herdrFailure("invalid_params", -32602);
  }
  const failing = term.failingPaste;
  if (failing !== null) {
    term.failingPaste = null;
    await failing();
    throw herdrFailure("unavailable");
  }
  if (term.state === "blocked") throw herdrFailure("blocked");
  term.inputs.push({ via: "paste", text: params.text });
  return { started: true, status: "working", turn: 2 };
}

function pressKeys(term: FakeClaudeTerminal, raw: unknown): unknown {
  const params = KeyParams.parse(raw);
  if (params.terminal !== CLAUDE.address) throw herdrFailure("not_found");
  if (params.keys.length === 0 || !params.keys.every((key) => KEY_RE.test(key))) {
    term.refusedKeys.push(params.keys);
    throw herdrFailure("invalid_params", -32602);
  }
  term.inputs.push({ via: "keys", keys: params.keys });
  return { status: term.state, turn: 1 };
}

async function answerProbe(term: FakeClaudeTerminal, raw: unknown): Promise<FakeHcExecWireResult> {
  const stdin = Buffer.from(ExecParams.parse(raw).input ?? "", "base64").toString("utf8");
  const requestLine = stdin.split("\n").find((line) => line.includes('"initialize"'));
  if (requestLine === undefined) return fakeHcExecWireResult();
  const request = InitializeRequest.parse(parseJson(requestLine, z.unknown()));
  const hook = term.probeHook;
  term.probeHook = null;
  if (hook !== null) await hook();
  const reply = { type: "control_response", response: { subtype: "success", request_id: request.request_id, response: { commands: PROBE_ANSWER } } };
  return fakeHcExecWireResult({ stdout: `${JSON.stringify(reply)}\n` });
}

function claudeTerminalSpec(cwd: string, state: HerdrCoreState): FakeHerdrTerminalSpec {
  const bornMs = Date.now() - 60_000;
  const pid = process.pid;
  return {
    address: CLAUDE.address, name: CLAUDE.name, argv: ["claude"], cwd, pid, turn: 1, reported: true, createdMs: bornMs,
    statusMs: bornMs + 500, status: statusOf(state), foreground: { pid, name: "claude", argv: ["claude"], cwd }, screen: "SCREEN_1154",
  };
}

function startCore(sandbox: string, term: FakeClaudeTerminal): Promise<FakeHerdrServerHandle> {
  const cwd = join(sandbox, "work", CLAUDE.name);
  mkdirSync(cwd, { recursive: true });
  return startFakeHerdrServer({
    coreInfo: { id: "local-core-1154", name: "local-host" },
    terminals: [claudeTerminalSpec(cwd, term.state)],
    handlers: {
      "terminal.send": (raw) => paste(term, raw),
      "terminal.keys": (raw) => pressKeys(term, raw),
      "machine.exec": (raw) => answerProbe(term, raw),
    },
    onAttachInput: (terminal, data) => {
      if (terminal === CLAUDE.address) term.inputs.push({ via: "raw", bytes: Buffer.from(data).toString("utf8") });
    },
  });
}

async function bootBackend(sandbox: string, core: FakeHerdrServerHandle): Promise<RunningServer> {
  const env = {
    HC_SESSION: "isolated-1154", ORCA_HC_BIN: core.hcBin, ORCA_HOME: join(sandbox, "orca"), ORCA_PORT: "0",
    XDG_DATA_HOME: join(sandbox, "data"), XDG_RUNTIME_DIR: join(sandbox, "run"),
  };
  try {
    return attachFakeHerdrCleanup(await startServer({ configOptions: { env }, sessionLocator: NO_SESSIONS }), core);
  } catch (err: unknown) {
    await core.close();
    throw err;
  }
}

export interface DoneEnv {
  /** The AI's status on the board right now (`GET /api/agents`): new_reply, idle, working, waiting, error ... */
  boardStatus(): Promise<string>;
  /** Waits until the board shows `status` for the AI. */
  waitForBoardStatus(status: string): Promise<void>;
  /** `POST /api/agents/<id>/read`: the owner has read the latest turn; fails the test unless the backend answers 200. */
  markRead(): Promise<void>;
  /** `GET /api/agents/<id>/slash-commands`, as the board's composer does as soon as `/` is typed. */
  listCommands(): Promise<HttpReply>;
  /** `POST /api/agents/<id>/messages` as the owner, with the board status the owner saw as `expectedStatus`. */
  send(text: string, expectedStatus: string): Promise<HttpReply>;
  /** Waits until what reached the terminal ends with Enter. */
  waitForSubmit(): Promise<void>;
  /** herdr-core reports a new status for the terminal (the board hears it as a status event). */
  setState(state: HerdrCoreState): void;
  /** The next paste that herdr-core would type runs `before`, then fails with kind `unavailable` and types nothing. */
  failNextPaste(before: Hook): void;
  /** The next slash-command probe runs `hook` before Claude Code answers it. */
  beforeNextProbeAnswer(hook: Hook): void;
  /** Everything the terminal received so far, in arrival order. */
  inputs(): readonly TerminalInput[];
  refusedSends(): readonly RefusedSend[];
  /** `terminal.keys` calls herdr-core refused (keys it does not know). */
  refusedKeys(): readonly (readonly string[])[];
}

function ownerHeaders(server: RunningServer): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
}

async function callApi(server: RunningServer, path: string, body?: unknown): Promise<HttpReply> {
  const init = body === undefined
    ? { headers: ownerHeaders(server) }
    : { method: "POST", headers: { ...ownerHeaders(server), "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, init);
  return { status: res.status, body: await res.text() };
}

function buildDoneEnv(server: RunningServer, agentId: string, core: FakeHerdrServerHandle, term: FakeClaudeTerminal): DoneEnv {
  const agentPath = `/agents/${encodeURIComponent(agentId)}`;
  const boardStatus = async (): Promise<string> => {
    const listed = parseJson((await callApi(server, "/agents")).body, AgentList);
    return listed.projects.flatMap((project) => project.agents).find((agent) => agent.id === agentId)?.status ?? "missing";
  };
  return {
    boardStatus,
    waitForBoardStatus: async (status) => {
      await vi.waitFor(async () => { expect(await boardStatus()).toBe(status); }, { timeout: 2_000, interval: 20 });
    },
    markRead: async () => {
      const reply = await callApi(server, `${agentPath}/read`, {});
      expect(reply.status, reply.body).toBe(200);
    },
    listCommands: () => callApi(server, `${agentPath}/slash-commands`),
    send: (text, expectedStatus) => callApi(server, `${agentPath}/messages`, { expectedStatus, text }),
    waitForSubmit: async () => {
      await vi.waitFor(() => {
        expect(promptText(term.inputs).endsWith("\r"), `input so far: ${JSON.stringify(term.inputs)}`).toBe(true);
      }, { timeout: 2_000, interval: 20 });
    },
    setState: (state) => {
      term.state = state;
      const status = statusOf(state);
      const statusMs = Date.now();
      core.patchTerminal(CLAUDE.address, { status, reported: true, statusMs });
      core.emitEvent({ type: "status", terminal: CLAUDE.address, data: { status, reported: true, status_ms: statusMs } });
    },
    failNextPaste: (before) => { term.failingPaste = before; },
    beforeNextProbeAnswer: (hook) => { term.probeHook = hook; },
    inputs: () => [...term.inputs],
    refusedSends: () => [...term.refusedSends],
    refusedKeys: () => [...term.refusedKeys],
  };
}

/** Runs `body` against a fresh isolated backend whose only AI is a Claude Code terminal in herdr-core state `initial`. */
export async function withDoneEnv(initial: HerdrCoreState, body: (env: DoneEnv) => Promise<void>): Promise<void> {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "orca-1154-")));
  const term = new FakeClaudeTerminal(initial);
  try {
    const core = await startCore(sandbox, term);
    const server = await bootBackend(sandbox, core);
    try {
      const ids = await listAgentIds(server, [CLAUDE.name]);
      await body(buildDoneEnv(server, ids.get(CLAUDE.name) ?? CLAUDE.name, core, term));
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

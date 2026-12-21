import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecWireResult, type FakeHcExecWireResult } from "./adapters/herdr-exec-test-fixture.ts";
import { listAgentIds } from "./agent-slash-commands-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  attachFakeHerdrCleanup,
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// #1027 fixture: one isolated backend (ORCA_HOME, HC_SESSION and XDG paths in a temporary folder) over the
// in-process fake herdr-core, with four idle AIs whose terminals record every byte the backend puts into them:
// - `terminal.send {terminal, text}` is a paste, exactly like real `hc send`: the terminal gets
//   PASTE_START + text + PASTE_END + "\r".
// - `terminal.keys {terminal, keys}` presses keys, checked the way real herdr-core checks them: a key is one printable
//   ASCII character or a named key (`space`, `enter`, `tab`, `esc`, `up`, `f5`, `ctrl+c`, `alt+x` ...). Anything else
//   (a multi-character string like "/compact", or a non-ASCII character) makes the whole call fail with
//   `unknown key "..."` and nothing is pressed.
// - input frames on a `terminal.attach` channel are raw bytes typed into the terminal.
// - `machine.exec` answers the Claude Code slash-command probe (an `initialize` control request on stdin) with
//   PROBED_COMMANDS, except in the working folder of AIS.claudeProbeBroken, where it exits 1. Any other probe-like
//   exec (a program other than `claude`) also exits 1; every other exec exits 0 with no output.

type AiProgram = "claude" | "agy" | "codex";

export interface AiSpec {
  readonly address: string;
  readonly name: string;
  readonly program: AiProgram;
}

export const AIS = {
  claude: { address: "t1", name: "claude-main", program: "claude" },
  claudeProbeBroken: { address: "t2", name: "claude-probe-broken", program: "claude" },
  agy: { address: "t3", name: "agy-main", program: "agy" },
  codex: { address: "t4", name: "codex-main", program: "codex" },
} as const satisfies Readonly<Record<string, AiSpec>>;

const ALL_AIS: readonly AiSpec[] = Object.values(AIS);
const STATUS_APP: Readonly<Record<AiProgram, string>> = { claude: "claude-code", agy: "agy", codex: "codex" };

/** The command list the fake Claude Code answers the probe with. */
const PROBED_COMMANDS = [
  { name: "compact", description: "Clear history but keep a summary in context", argumentHint: "<instructions>", aliases: [], builtin: true },
  { name: "clear", description: "Clear conversation history and free up context", argumentHint: null, aliases: ["reset", "new"], builtin: true },
  { name: "grilling", description: "Grill the user about a plan, one question at a time", argumentHint: "[topic]", aliases: [], builtin: false },
] as const;

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

export type TerminalInput =
  | { readonly via: "paste"; readonly text: string }
  | { readonly via: "keys"; readonly keys: readonly string[] }
  | { readonly via: "raw"; readonly bytes: string };

const NAMED_KEYS = new Set([
  "enter", "return", "esc", "escape", "tab", "space", "backspace", "delete", "insert", "home", "end", "pageup", "pagedown",
  "up", "down", "left", "right", ...[...Array(12).keys()].map((i) => `f${String(i + 1)}`),
]);
const MODIFIERS_RE = /^(?:(?:ctrl|alt|shift|meta)\+)+/iu;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]$/u;

function isHcKey(key: string): boolean {
  const base = key.replace(MODIFIERS_RE, "");
  return PRINTABLE_ASCII_RE.test(base) || NAMED_KEYS.has(base.toLowerCase());
}

/** A key that is not typing: any modifier combination (ctrl+…, alt+…, shift+…, meta+…) or esc. */
function isDangerousKey(key: string): boolean {
  return MODIFIERS_RE.test(key) || /^(?:esc|escape)$/iu.test(key);
}

function keyText(key: string): string {
  if (key.length === 1) return key;
  const lower = key.toLowerCase();
  if (lower === "space") return " ";
  if (lower === "enter" || lower === "return") return "\r";
  if (lower === "tab") return "\t";
  return `<${key}>`;
}

function withoutPasteMarkers(bytes: string): string {
  return bytes.replaceAll(PASTE_START, "").replaceAll(PASTE_END, "");
}

function inputText(input: TerminalInput): string {
  switch (input.via) {
    case "paste": return `${input.text}\r`;
    case "keys": return input.keys.map(keyText).join("");
    case "raw": return withoutPasteMarkers(input.bytes);
  }
}

/** What the AI's input box ends up holding, pastes expanded, with "\r" wherever the input was submitted. */
export function promptText(inputs: readonly TerminalInput[]): string {
  return inputs.map(inputText).join("");
}

/** Everything that reached the terminal as a paste: `terminal.send` texts and bracketed segments of raw input. */
export function pastedTexts(inputs: readonly TerminalInput[]): readonly string[] {
  return inputs.flatMap((input) => {
    if (input.via === "paste") return [input.text];
    if (input.via === "keys") return [];
    return input.bytes.split(PASTE_START).slice(1).map((part) => {
      const end = part.indexOf(PASTE_END);
      return end < 0 ? part : part.slice(0, end);
    });
  });
}

/** What was typed key by key (pressed keys and raw bytes) before the first paste reached the terminal. */
export function typedBeforeFirstPaste(inputs: readonly TerminalInput[]): string {
  let typed = "";
  for (const input of inputs) {
    if (input.via === "paste") break;
    if (input.via === "keys") typed += input.keys.map(keyText).join("");
    if (input.via === "raw") {
      const cut = input.bytes.indexOf(PASTE_START);
      typed += cut < 0 ? input.bytes : input.bytes.slice(0, cut);
      if (cut >= 0) break;
    }
  }
  return typed;
}

/** Pressed keys that are not typing, plus control bytes (other than \r, \n, \t) typed as raw input. */
export function dangerousInputs(inputs: readonly TerminalInput[]): readonly string[] {
  return inputs.flatMap((input) => {
    if (input.via === "keys") return input.keys.filter(isDangerousKey);
    if (input.via === "paste") return [];
    const typed = withoutPasteMarkers(input.bytes);
    const found: string[] = [];
    for (let i = 0; i < typed.length; i += 1) {
      const code = typed.charCodeAt(i);
      const allowed = code === 0x0d || code === 0x0a || code === 0x09;
      if ((code < 0x20 && !allowed) || code === 0x7f) found.push(`0x${code.toString(16).padStart(2, "0")}`);
    }
    return found;
  });
}

class TerminalInputLog {
  private readonly inputs = new Map<string, TerminalInput[]>();
  private readonly rejected = new Map<string, (readonly string[])[]>();

  record(terminal: string, input: TerminalInput): void {
    this.inputs.set(terminal, [...(this.inputs.get(terminal) ?? []), input]);
  }

  reject(terminal: string, keys: readonly string[]): void {
    this.rejected.set(terminal, [...(this.rejected.get(terminal) ?? []), keys]);
  }

  inputsOf(terminal: string): readonly TerminalInput[] { return this.inputs.get(terminal) ?? []; }
  rejectedOf(terminal: string): readonly (readonly string[])[] { return this.rejected.get(terminal) ?? []; }
}

const SendParamsSchema = z.object({ terminal: z.string(), text: z.string() });
const KeysParamsSchema = z.object({ terminal: z.string(), keys: z.array(z.string()) });
const ExecParamsSchema = z.object({ argv: z.array(z.string()), cwd: z.string().optional(), input: z.string().optional() });
const InitializeLineSchema = z.object({
  type: z.literal("control_request"), request_id: z.string(), request: z.object({ subtype: z.literal("initialize") }),
});

function rpcError(code: number, message: string, kind: string): Error {
  return Object.assign(new Error(message), { code, data: { kind } });
}

function knownTerminal(terminal: string): string {
  if (!ALL_AIS.some((ai) => ai.address === terminal)) throw rpcError(-32000, "not_found", "not_found");
  return terminal;
}

function initializeRequestId(inputBase64: string | undefined): string | null {
  if (inputBase64 === undefined) return null;
  for (const line of Buffer.from(inputBase64, "base64").toString("utf8").split("\n")) {
    if (line.trim() === "") continue;
    const parsed = InitializeLineSchema.safeParse(parseJson(line, z.unknown()));
    if (parsed.success) return parsed.data.request_id;
  }
  return null;
}

function answerExec(raw: unknown): FakeHcExecWireResult {
  const params = ExecParamsSchema.parse(raw);
  const requestId = initializeRequestId(params.input);
  if (requestId === null) return fakeHcExecWireResult();
  const isClaude = params.argv.some((arg) => /(?:^|[\s/])claude$/u.test(arg));
  if (!isClaude || basename(params.cwd ?? "") === AIS.claudeProbeBroken.name) {
    return fakeHcExecWireResult({ code: 1, stderr: "fake probe: cannot list commands here\n" });
  }
  const response = { subtype: "success", request_id: requestId, response: { commands: PROBED_COMMANDS } };
  return fakeHcExecWireResult({ stdout: `${JSON.stringify({ type: "control_response", response })}\n` });
}

function pressKeys(log: TerminalInputLog, raw: unknown): { readonly status: string; readonly turn: number } {
  const params = KeysParamsSchema.parse(raw);
  const terminal = knownTerminal(params.terminal);
  const bad = params.keys.length === 0 ? "" : params.keys.find((key) => !isHcKey(key));
  if (bad !== undefined) {
    log.reject(terminal, params.keys);
    throw rpcError(-32602, `unknown key "${bad}"`, "invalid_params");
  }
  log.record(terminal, { via: "keys", keys: params.keys });
  return { status: "idle", turn: 1 };
}

function terminalSpec(ai: AiSpec, cwd: string, index: number): FakeHerdrTerminalSpec {
  const created = Date.now() - 60_000 + index * 1_000;
  const pid = process.pid;
  return {
    address: ai.address, name: ai.name, argv: [ai.program], cwd, createdMs: created, statusMs: created + 500, turn: 1,
    reported: true, pid, status: { state: "idle", app: STATUS_APP[ai.program] },
    foreground: { pid, name: ai.program, argv: [ai.program], cwd }, screen: `SCREEN_1027_${ai.name}`,
  };
}

function startInputRecordingHerdr(root: string, log: TerminalInputLog): Promise<FakeHerdrServerHandle> {
  const terminals = ALL_AIS.map((ai, index) => {
    const cwd = join(root, "work", ai.name);
    mkdirSync(cwd, { recursive: true });
    return terminalSpec(ai, cwd, index);
  });
  return startFakeHerdrServer({
    coreInfo: { id: "local-core-1027", name: "local-host" },
    terminals,
    handlers: {
      "terminal.send": (raw) => {
        const params = SendParamsSchema.parse(raw);
        log.record(knownTerminal(params.terminal), { via: "paste", text: params.text });
        return { started: true, status: "working", turn: 2 };
      },
      "terminal.keys": (raw) => pressKeys(log, raw),
      "machine.exec": (raw) => answerExec(raw),
    },
    onAttachInput: (terminal, data) => { log.record(terminal, { via: "raw", bytes: Buffer.from(data).toString("utf8") }); },
  });
}

interface HttpReply {
  readonly status: number;
  readonly body: string;
}

export interface SendEnv {
  /** `GET /api/agents/<id>/slash-commands`, as the board's composer does as soon as `/` is typed. */
  listCommands(ai: AiSpec): Promise<HttpReply>;
  /** `POST /api/agents/<id>/messages` as the owner; fails the test unless the backend answers 200. */
  send(ai: AiSpec, text: string): Promise<void>;
  /** Everything the AI's terminal received so far, in arrival order. */
  inputs(ai: AiSpec): readonly TerminalInput[];
  /** `terminal.keys` calls the fake herdr-core refused (keys real herdr-core does not know). */
  rejectedKeys(ai: AiSpec): readonly (readonly string[])[];
  /** Waits until the input sent to the AI after the first `from` inputs has been submitted, and returns it. */
  waitForSubmit(ai: AiSpec, from?: number): Promise<readonly TerminalInput[]>;
}

const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

function ownerHeaders(server: RunningServer): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
}

function buildEnv(server: RunningServer, ids: ReadonlyMap<string, string>, log: TerminalInputLog): SendEnv {
  const agentPath = (ai: AiSpec): string => `${server.baseUrl}${API_PREFIX}/agents/${encodeURIComponent(ids.get(ai.name) ?? ai.name)}`;
  return {
    listCommands: async (ai) => {
      const res = await fetch(`${agentPath(ai)}/slash-commands`, { headers: ownerHeaders(server) });
      return { status: res.status, body: await res.text() };
    },
    send: async (ai, text) => {
      const res = await fetch(`${agentPath(ai)}/messages`, {
        method: "POST", headers: { ...ownerHeaders(server), "content-type": "application/json" },
        body: JSON.stringify({ expectedStatus: "idle", text }),
      });
      const body = await res.text();
      expect(res.status, `sending ${JSON.stringify(text)} to ${ai.name}: ${body}`).toBe(200);
    },
    inputs: (ai) => log.inputsOf(ai.address),
    rejectedKeys: (ai) => log.rejectedOf(ai.address),
    waitForSubmit: async (ai, from = 0) => {
      await vi.waitFor(() => {
        const sent = log.inputsOf(ai.address).slice(from);
        expect(promptText(sent).endsWith("\r"), `input so far: ${JSON.stringify(sent)}`).toBe(true);
      }, { timeout: 2_000, interval: 20 });
      return log.inputsOf(ai.address).slice(from);
    },
  };
}

/** Runs `body` against a fresh isolated backend with the four AIs in AIS, then stops it and removes the sandbox. */
export async function withSendEnv(body: (env: SendEnv) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1027-")));
  const log = new TerminalInputLog();
  try {
    const fakeHerdr = await startInputRecordingHerdr(root, log);
    const env = {
      ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fakeHerdr.hcBin, HC_SESSION: "isolated-1027",
      XDG_RUNTIME_DIR: join(root, "xdg-rt"), XDG_DATA_HOME: join(root, "xdg-data"),
    };
    let server: RunningServer;
    try {
      server = attachFakeHerdrCleanup(await startServer({ configOptions: { env }, sessionLocator: EMPTY_SESSIONS }), fakeHerdr);
    } catch (err: unknown) {
      await fakeHerdr.close();
      throw err;
    }
    try {
      const ids = await listAgentIds(server, ALL_AIS.map((ai) => ai.name));
      await body(buildEnv(server, ids, log));
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

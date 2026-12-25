import { chmodSync, renameSync, writeFileSync } from "node:fs";

// #449 acceptance fakes. Nothing here starts a real Claude Code or touches a real herdr-core session.
//
// - fake `claude`: records how it was started (arguments, working folder) and every stdin line it read, then
//   behaves as told by a behavior file (answer the `initialize` control request, exit non-zero, print garbage,
//   answer with an unreadable command list, or hang until it is ended).
// - fake `agy`: only records that it was started.
// - fake herdr-core (`hc connect`): lists the terminals and machines it was given; `machine.exec` records the call
//   and really runs the program here (for the remote machine too), with the given working folder, stdin and
//   timeout, so the fake `claude` sees exactly what the backend asked herdr-core to run. Like real herdr-core,
//   a program that cannot start is an RPC error of kind `spawn_failed`, and a timeout ends the program and
//   everything it started and answers `timed_out: true`.

export type FakeClaudeMode = "answer" | "exit_nonzero" | "garbage" | "bad_commands" | "hang";

export interface ProbeCommand {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string;
  readonly aliases: readonly string[];
  readonly builtin: boolean;
}

export interface FakeClaudeBehavior {
  readonly mode: FakeClaudeMode;
  /** How long the fake waits before answering `initialize` (mode `answer`). */
  readonly delayMs?: number;
  readonly commands?: readonly ProbeCommand[];
}

export interface FakeHcState {
  readonly coreName: string;
  readonly terminals: readonly Record<string, unknown>[];
  readonly machines: readonly Record<string, unknown>[];
  readonly execLog: string;
}

const FAKE_CLAUDE_SOURCE = String.raw`#!__NODE__
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const RUN_LOG = __RUN_LOG__;
const behavior = JSON.parse(readFileSync(__BEHAVIOR_FILE__, "utf8"));
const note = (event, extra) => appendFileSync(RUN_LOG, JSON.stringify({ program: "claude", pid: process.pid, event, ...extra }) + "\n");
const emit = (text) => new Promise((done) => { process.stdout.write(text + "\n", done); });
note("start", { argv: process.argv.slice(2), cwd: process.cwd() });
if (behavior.mode === "hang") { setInterval(() => undefined, 1000); setTimeout(() => process.exit(0), 15000); }
let answered = false;
let inputClosed = false;
const leaveWhenDone = () => { if (answered && inputClosed) process.exit(0); };
async function answer(request) {
  if (behavior.mode === "hang") return;
  if (behavior.mode === "exit_nonzero") { process.stderr.write("fake claude: fatal startup error\n", () => process.exit(3)); return; }
  if (behavior.mode === "garbage") { await emit("<<fake claude: this is not json>> {{{"); process.exit(0); }
  await new Promise((done) => setTimeout(done, behavior.delayMs ?? 0));
  await emit(JSON.stringify({ type: "system", subtype: "hook_response", hook_name: "SessionStart:startup", exit_code: 0, stdout: "", stderr: "" }));
  const commands = behavior.mode === "bad_commands" ? "not a list of commands" : behavior.commands;
  const response = { commands, output_style: "default", available_output_styles: ["default"], models: [] };
  await emit(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response } }));
  if (behavior.mode === "bad_commands") process.exit(0);
  answered = true;
  leaveWhenDone();
}
createInterface({ input: process.stdin })
  .on("line", (line) => {
    note("stdin", { line });
    let message = null;
    try { message = JSON.parse(line); } catch { return; }
    const isInitialize = message !== null && message.type === "control_request" && message.request && message.request.subtype === "initialize";
    if (isInitialize) void answer(message);
  })
  .on("close", () => { inputClosed = true; leaveWhenDone(); });
`;

const FAKE_AGY_SOURCE = String.raw`#!__NODE__
import { appendFileSync } from "node:fs";
appendFileSync(__RUN_LOG__, JSON.stringify({ program: "agy", pid: process.pid, event: "start", argv: process.argv.slice(2), cwd: process.cwd() }) + "\n");
`;

const FAKE_HC_SOURCE = String.raw`#!__NODE__
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] !== "connect") { process.stderr.write("fake hc (#449): only connect\n"); process.exit(2); }
const STATE = __STATE__;
const SIGNALS = { SIGTERM: 15, SIGKILL: 9 };
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id, result) => write({ id, result });
const fail = (id, kind, message) => write({ id, error: { code: -32000, message, data: { kind } } });
const endGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch { return false; } return true; };
function runHere(id, params) {
  const started = Date.now();
  const argv = Array.isArray(params.argv) ? params.argv : [];
  const child = spawn(argv[0], argv.slice(1), {
    cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
    env: { ...process.env, ...(params.env ?? {}) },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = [];
  const err = [];
  let timedOut = false;
  let answeredCall = false;
  child.stdout.on("data", (chunk) => out.push(chunk));
  child.stderr.on("data", (chunk) => err.push(chunk));
  child.stdin.on("error", () => undefined);
  child.stdin.end(typeof params.input === "string" ? Buffer.from(params.input, "base64") : undefined);
  const timer = setTimeout(() => {
    timedOut = true;
    endGroup(child.pid, "SIGTERM");
    setTimeout(() => endGroup(child.pid, "SIGKILL"), 1000).unref();
  }, (typeof params.timeout === "number" ? params.timeout : 60) * 1000);
  child.on("error", (error) => {
    clearTimeout(timer);
    if (answeredCall) return;
    answeredCall = true;
    fail(id, "spawn_failed", "cannot start " + String(argv[0]) + ": " + error.message);
  });
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    if (answeredCall) return;
    answeredCall = true;
    reply(id, {
      code: timedOut ? null : code, signal: signal === null ? null : (SIGNALS[signal] ?? 15),
      stdout: Buffer.concat(out).toString("base64"), stderr: Buffer.concat(err).toString("base64"),
      truncated: false, timed_out: timedOut, ms: Date.now() - started,
    });
  });
}
function exec(id, params) {
  const on = typeof params.on === "string" ? params.on : null;
  const input = typeof params.input === "string" ? Buffer.from(params.input, "base64").toString("utf8") : null;
  appendFileSync(STATE.execLog, JSON.stringify({ on, argv: params.argv ?? [], cwd: params.cwd ?? null, input, timeout: params.timeout ?? null }) + "\n");
  if (on === null || on === STATE.coreName) return runHere(id, params);
  const machine = STATE.machines.find((item) => item.name === on);
  if (machine === undefined) return fail(id, "not_found", "no machine named " + on);
  if (machine.state !== "connected") return fail(id, "unreachable", "machine " + on + " is unreachable");
  return runHere(id, params);
}
const answers = {
  "hello": () => ({ core: { id: "slash-commands-449-core", name: STATE.coreName }, version: "0.1.23" }),
  "events.subscribe": () => ({ seq: 1, terminals: STATE.terminals }),
  "terminal.list": () => ({ terminals: STATE.terminals, hidden_finished: 0, machines: STATE.machines }),
  "machine.list": () => ({ machines: STATE.machines }),
};
createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (line.trim() === "") return;
    const request = JSON.parse(line);
    if (request.method === "machine.exec") return exec(request.id, request.params ?? {});
    const answer = answers[request.method];
    if (answer === undefined) return fail(request.id, "not_found", "fake hc (#449) does not answer " + request.method);
    return reply(request.id, answer());
  })
  .on("close", () => process.exit(0));
`;

function fill(source: string, values: Readonly<Record<string, string>>): string {
  let out = source.replaceAll("__NODE__", () => process.execPath);
  for (const [token, value] of Object.entries(values)) out = out.replaceAll(token, () => value);
  return out;
}

function writeExecutable(path: string, source: string): void {
  const tmp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, source, { encoding: "utf8", mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, path);
}

/** Writes the fake `claude` at `path`; it appends to `runLog` and reads `behaviorFile` each time it starts. */
export function writeFakeClaude(path: string, runLog: string, behaviorFile: string): void {
  writeExecutable(path, fill(FAKE_CLAUDE_SOURCE, {
    __RUN_LOG__: JSON.stringify(runLog),
    __BEHAVIOR_FILE__: JSON.stringify(behaviorFile),
  }));
}

/** Writes the fake `agy` at `path`; it only appends its start to `runLog`. */
export function writeFakeAgy(path: string, runLog: string): void {
  writeExecutable(path, fill(FAKE_AGY_SOURCE, { __RUN_LOG__: JSON.stringify(runLog) }));
}

/** Writes the fake herdr-core client at `path`. */
export function writeFakeHc(path: string, state: FakeHcState): void {
  writeExecutable(path, fill(FAKE_HC_SOURCE, { __STATE__: JSON.stringify(state) }));
}

export function writeBehavior(behaviorFile: string, behavior: FakeClaudeBehavior): void {
  const tmp = `${behaviorFile}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, JSON.stringify(behavior), "utf8");
  renameSync(tmp, behaviorFile);
}

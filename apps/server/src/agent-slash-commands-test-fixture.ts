import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ALL_ERROR_CODES,
  ALL_ERROR_MESSAGE_I18N_KEYS,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  parseJson,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  writeBehavior,
  writeFakeAgy,
  writeFakeClaude,
  writeFakeHc,
  type FakeClaudeBehavior,
  type ProbeCommand,
} from "./agent-slash-commands-fakes-test-fixture.ts";
import { API_PREFIX, loadServerConfig, startServer, type RunningServer } from "./index.ts";
import { findRunningProcessesByCmdline, isProcessAlive } from "./testing/host-process-inspection-test-fixture.ts";

// #449 acceptance fixture: one isolated backend (ORCA_HOME, HC_SESSION and XDG paths in a temporary folder) over the
// fake herdr-core, with the fake `claude` / `agy` first on PATH and every PATH folder that holds a real `claude` or
// `agy` left out, so no real Claude Code can ever start. The backend clock is the existing `startServer({ now })`.

export const BOX2 = "box2";
/** The home folder the backend is told about; paths under it must come back starting with `~`. */
export const HOME_DIR = "/home/example";
/** Exactly the arguments #449 asks the probe to start `claude` with (no `--bare`). */
export const PROBE_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
/**
 * The probe time limit is injected through the config file: `[agents] slash_commands_probe_timeout_seconds`.
 * Its default lives in the bundled defaults.toml like every other default.
 */
export const PROBE_TIMEOUT_SECTION = "agents";
export const PROBE_TIMEOUT_KEY = "slash_commands_probe_timeout_seconds";

/** Every error code registered in packages/contract before #449; the probe error must be a new one. */
const ERROR_CODES_BEFORE_449: readonly string[] = [
  "UNAUTHORIZED", "FORBIDDEN", "CONTRACT_VERSION_MISMATCH", "INVALID_INPUT", "AGENT_NOT_FOUND", "INVALID_ONE_TIME_CODE",
  "BACKEND_UNAVAILABLE", "INTERNAL_ERROR", "DEVICE_NOT_FOUND", "RATE_LIMITED", "TERMINAL_NOT_FOUND",
  "CONVERSATION_SESSION_NOT_FOUND", "CONVERSATION_OUTPUT_NOT_FOUND", "INVALID_CURSOR", "AGENT_STATUS_NOT_SENDABLE",
  "AGENT_NOT_RUNNING", "TERMINAL_NOT_READY", "IMAGE_ATTACHMENT_NOT_FOUND", "IMAGE_TOO_LARGE", "UNSUPPORTED_IMAGE_TYPE",
  "MACHINE_UNREACHABLE", "QUESTION_NOT_FOUND", "QUESTION_ALREADY_RESOLVED", "QUESTION_NOT_ANSWERABLE_ON_BOARD",
  "BOARD_DEVICE_CREDENTIAL_REQUIRED", "INVALID_QUESTION_ANSWER", "LAUNCH_PROVIDER_UNSUPPORTED", "MACHINE_NOT_FOUND",
  "AGENT_LAUNCH_FAILED",
];

/** What the fake `claude` answers by default: user, project and plugin skills plus built-in commands. */
export const PROBE_COMMANDS: readonly ProbeCommand[] = [
  { name: "grilling", description: "Grill the user about a plan, one question at a time (user)", argumentHint: "[topic]", aliases: [], builtin: false },
  { name: "plain-talk", description: "Rewrite a message for the owner in plain words (project)", argumentHint: "<draft>", aliases: ["pt"], builtin: false },
  { name: "superpowers:brainstorming", description: "Explore an idea before building it", argumentHint: "[idea]", aliases: [], builtin: false },
  { name: "compact", description: "Clear history but keep a summary in context", argumentHint: "<instructions>", aliases: [], builtin: true },
  { name: "clear", description: "Clear conversation history and free up context", argumentHint: "[note]", aliases: ["reset", "new"], builtin: true },
];

export interface TerminalSpec {
  readonly name: string;
  readonly provider: "claude" | "agy";
  /** Working folder name; every terminal with the same `dir` shares one folder. */
  readonly dir: string;
  readonly machine?: typeof BOX2;
}

export interface EnvOptions {
  readonly terminals: readonly TerminalSpec[];
  readonly claudeInstalled?: boolean;
  readonly behavior?: FakeClaudeBehavior;
  readonly box2State?: "connected" | "unreachable";
  readonly probeTimeoutSeconds?: number;
}

export interface SlashReply {
  readonly status: number;
  readonly body: unknown;
  readonly elapsedMs: number;
}

export interface ClaudeRun {
  readonly pid: number;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly stdin: readonly string[];
}

export interface ExecCall {
  readonly on: string | null;
  readonly argv: readonly string[];
  readonly cwd: string | null;
  readonly input: string | null;
}

export interface SlashEnv {
  readonly server: RunningServer;
  dirOf(dir: string): string;
  agentId(name: string): string;
  advanceClockMinutes(minutes: number): void;
  slashCommands(agentId: string, options?: { readonly refresh?: boolean; readonly token?: string }): Promise<SlashReply>;
  setBehavior(behavior: FakeClaudeBehavior): void;
  claudeRuns(): readonly ClaudeRun[];
  agyStarts(): number;
  execCalls(): readonly ExecCall[];
}

const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const RunLineSchema = z.object({
  program: z.enum(["claude", "agy"]), pid: z.number().int(), event: z.enum(["start", "stdin"]),
  argv: z.array(z.string()).optional(), cwd: z.string().optional(), line: z.string().optional(),
});
const ExecLineSchema = z.object({
  on: z.string().nullable(), argv: z.array(z.string()), cwd: z.string().nullable(), input: z.string().nullable(),
});
const ListedAgentsSchema = z.object({
  projects: z.array(z.object({ agents: z.array(z.object({ id: z.string(), name: z.string() })) })),
});

function readLines<T>(file: string, schema: z.ZodType<T>): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => parseJson(line, schema));
}

function collectClaudeRuns(runLog: string): ClaudeRun[] {
  const runs = new Map<number, { pid: number; argv: string[]; cwd: string; stdin: string[] }>();
  for (const line of readLines(runLog, RunLineSchema).filter((item) => item.program === "claude")) {
    const run = runs.get(line.pid) ?? { pid: line.pid, argv: [], cwd: "", stdin: [] };
    if (line.event === "start") Object.assign(run, { argv: line.argv ?? [], cwd: line.cwd ?? "" });
    if (line.event === "stdin") run.stdin.push(line.line ?? "");
    runs.set(line.pid, run);
  }
  return [...runs.values()];
}

/** PATH with the fake bin folder first and every folder holding a real `claude` or `agy` left out. */
function isolatedPath(fakeBinDir: string): string {
  const kept = (process.env["PATH"] ?? "").split(delimiter).filter(
    (dir) => dir !== "" && !existsSync(join(dir, "claude")) && !existsSync(join(dir, "agy")),
  );
  return [fakeBinDir, ...kept].join(delimiter);
}

export function terminalRecord(spec: TerminalSpec, index: number, cwd: string, createdMs: number): Record<string, unknown> {
  const bin = spec.provider === "agy" ? "agy" : "claude";
  return {
    address: spec.machine === undefined ? `t${String(index + 1)}` : `${spec.machine}/r${String(index + 1)}`,
    name: spec.name, labels: {}, parent: null, cwd, state: "live", title: "", turn: 1, reported: true,
    created_ms: createdMs + index * 1_000, status_ms: createdMs + index * 1_000 + 500,
    pid: process.pid, argv: [bin], foreground: { pid: process.pid, name: bin, argv: [bin], cwd },
    status: { state: "idle", app: spec.provider === "agy" ? "agy" : "claude-code" },
  };
}

function writeProbeTimeout(serverEnv: Readonly<Record<string, string>>, seconds: number): void {
  const configFile = loadServerConfig({ env: serverEnv, homeDir: HOME_DIR }).paths.configFile;
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, `[${PROBE_TIMEOUT_SECTION}]\n${PROBE_TIMEOUT_KEY} = ${String(seconds)}\n`, "utf8");
}

export async function listAgentIds(server: RunningServer, names: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const ids = new Map<string, string>();
  await vi.waitFor(async () => {
    const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
    });
    const listed = parseJson(await res.text(), ListedAgentsSchema);
    for (const agent of listed.projects.flatMap((project) => project.agents)) ids.set(agent.name, agent.id);
    expect([...ids.keys()].sort()).toEqual([...names].sort());
  }, { timeout: 3_000, interval: 25 });
  return ids;
}

async function requestSlashCommands(
  server: RunningServer, agentId: string, options: { readonly refresh?: boolean; readonly token?: string },
): Promise<SlashReply> {
  const query = options.refresh === true ? "?refresh=true" : "";
  const started = performance.now();
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents/${encodeURIComponent(agentId)}/slash-commands${query}`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${options.token ?? server.ownerToken}` },
  });
  const text = await res.text();
  const elapsedMs = performance.now() - started;
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  return { status: res.status, body: isJson ? parseJson(text, z.unknown()) : text, elapsedMs };
}

interface Sandbox {
  readonly root: string;
  readonly runLog: string;
  readonly execLog: string;
  readonly behaviorFile: string;
  readonly serverEnv: Readonly<Record<string, string>>;
}

function prepareSandbox(root: string, options: EnvOptions, clockMs: number): Sandbox {
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const sandbox = {
    root, runLog: join(root, "runs.jsonl"), execLog: join(root, "exec-calls.jsonl"), behaviorFile: join(root, "behavior.json"),
  };
  writeBehavior(sandbox.behaviorFile, options.behavior ?? { mode: "answer", commands: PROBE_COMMANDS });
  if (options.claudeInstalled !== false) writeFakeClaude(join(binDir, "claude"), sandbox.runLog, sandbox.behaviorFile);
  writeFakeAgy(join(binDir, "agy"), sandbox.runLog);
  const terminals = options.terminals.map((spec, index) => {
    const cwd = join(root, "work", spec.dir);
    mkdirSync(cwd, { recursive: true });
    return terminalRecord(spec, index, cwd, clockMs - 60_000);
  });
  const machines = options.terminals.some((spec) => spec.machine === BOX2)
    ? [{ name: BOX2, target: "ssh", id: "box2-core-449", host: "box2.invalid", session: "box2", version: "0.1.23", state: options.box2State ?? "connected" }]
    : [];
  const hcBin = join(root, "fake-hc-449");
  writeFakeHc(hcBin, { coreName: "slash-449-here", terminals, machines, execLog: sandbox.execLog });
  const serverEnv = {
    ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "orca-slash-449",
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"), XDG_DATA_HOME: join(root, "xdg-data"), PATH: isolatedPath(binDir),
  };
  if (options.probeTimeoutSeconds !== undefined) writeProbeTimeout(serverEnv, options.probeTimeoutSeconds);
  return { ...sandbox, serverEnv };
}

const FAKE_PROCESS_STOP_WAIT_MS = 1_500;
const FAKE_PROCESS_POLL_INTERVAL_MS = 15;

function runningPidsFor(needles: readonly string[]): number[] {
  const pids = new Set<number>();
  for (const needle of needles) {
    for (const line of findRunningProcessesByCmdline(needle)) {
      const pid = Number.parseInt(line.trim().split(/\s+/u)[0] ?? "", 10);
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    }
  }
  return [...pids];
}

function sendFakeProcessSignal(pid: number, signal: NodeJS.Signals, group: boolean): void {
  const targets = group ? [-pid, pid] : [pid];
  for (const target of targets) {
    try {
      process.kill(target, signal);
      return;
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
      if (code === "ESRCH") continue;
      if (code === "EPERM") return;
      throw err;
    }
  }
}

async function waitForPidsGone(pids: readonly number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter((pid) => isProcessAlive(pid));
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise<void>((done) => {
      setTimeout(done, FAKE_PROCESS_POLL_INTERVAL_MS);
    });
    alive = alive.filter((pid) => isProcessAlive(pid));
  }
  return alive;
}

function asError(err: unknown, fallbackMessage: string): Error {
  return err instanceof Error ? err : new Error(fallbackMessage, { cause: err });
}

function signalFakePids(
  pids: readonly number[],
  signal: NodeJS.Signals,
  group: boolean,
  failedPids: Set<number>,
  errors: unknown[],
): number[] {
  const signaled: number[] = [];
  for (const pid of pids) {
    try {
      sendFakeProcessSignal(pid, signal, group);
      signaled.push(pid);
    } catch (err: unknown) {
      errors.push(err);
      failedPids.add(pid);
    }
  }
  return signaled;
}

async function stopFakeProcesses(root: string): Promise<void> {
  const hcNeedles = [join(root, "fake-hc-449")];
  const probeNeedles = [join(root, "bin", "claude"), join(root, "bin", "agy")];
  const signalErrors: unknown[] = [];
  const failedSignalPids = new Set<number>();
  const hcPids = signalFakePids(runningPidsFor(hcNeedles), "SIGTERM", false, failedSignalPids, signalErrors);
  const probePids = signalFakePids(runningPidsFor(probeNeedles), "SIGTERM", true, failedSignalPids, signalErrors);
  let remainingHc = await waitForPidsGone(hcPids, FAKE_PROCESS_STOP_WAIT_MS);
  let remainingProbe = await waitForPidsGone(probePids, FAKE_PROCESS_STOP_WAIT_MS);
  if (remainingHc.length > 0) {
    const killedHc = signalFakePids(remainingHc, "SIGKILL", false, failedSignalPids, signalErrors);
    remainingHc = await waitForPidsGone(killedHc, FAKE_PROCESS_STOP_WAIT_MS);
  }
  if (remainingProbe.length > 0) {
    const killedProbe = signalFakePids(remainingProbe, "SIGKILL", true, failedSignalPids, signalErrors);
    remainingProbe = await waitForPidsGone(killedProbe, FAKE_PROCESS_STOP_WAIT_MS);
  }
  const stragglers = runningPidsFor(probeNeedles).filter(
    (pid) => !remainingProbe.includes(pid) && !failedSignalPids.has(pid),
  );
  if (stragglers.length > 0) {
    const killedStragglers = signalFakePids(stragglers, "SIGKILL", true, failedSignalPids, signalErrors);
    remainingProbe = [...remainingProbe, ...(await waitForPidsGone(killedStragglers, FAKE_PROCESS_STOP_WAIT_MS))];
  }
  const remaining = [...new Set([...remainingHc, ...remainingProbe])];
  const errors = [...signalErrors];
  if (remaining.length > 0) {
    errors.push(new Error(`Fake slash-commands processes still alive before removing ${root}: ${remaining.join(", ")}`));
  }
  if (errors.length === 1) {
    throw asError(errors[0], `Failed to stop fake slash-commands processes for ${root}`);
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, `Failed to stop fake slash-commands processes for ${root}`);
  }
}

/** Runs `body` against a fresh isolated backend built from `options`, then stops it and removes the sandbox. */
export async function withSlashEnv(options: EnvOptions, body: (env: SlashEnv) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-slash-449-")));
  const clock = { ms: Date.now() };
  let primaryError: { readonly value: unknown } | null = null;
  const cleanupErrors: unknown[] = [];
  try {
    const sandbox = prepareSandbox(root, options, clock.ms);
    vi.stubEnv("PATH", sandbox.serverEnv["PATH"]);
    const server = await startServer({
      configOptions: { env: sandbox.serverEnv, homeDir: HOME_DIR }, sessionLocator: EMPTY_SESSIONS, now: () => new Date(clock.ms),
    });
    try {
      const ids = await listAgentIds(server, options.terminals.map((spec) => spec.name));
      await body({
        server,
        dirOf: (dir) => join(root, "work", dir),
        agentId: (name) => ids.get(name) ?? `missing:${name}`,
        advanceClockMinutes: (minutes) => { clock.ms += minutes * 60_000; },
        slashCommands: (agentId, requestOptions = {}) => requestSlashCommands(server, agentId, requestOptions),
        setBehavior: (behavior) => { writeBehavior(sandbox.behaviorFile, behavior); },
        claudeRuns: () => collectClaudeRuns(sandbox.runLog),
        agyStarts: () => readLines(sandbox.runLog, RunLineSchema).filter((line) => line.program === "agy").length,
        execCalls: () => readLines(sandbox.execLog, ExecLineSchema),
      });
    } catch (err: unknown) {
      primaryError = { value: err };
    } finally {
      try {
        await server.stop();
      } catch (err: unknown) {
        cleanupErrors.push(err);
      }
    }
  } catch (err: unknown) {
    if (primaryError === null) primaryError = { value: err };
  } finally {
    vi.unstubAllEnvs();
    try {
      await stopFakeProcesses(root);
    } catch (err: unknown) {
      cleanupErrors.push(err);
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (err: unknown) {
      cleanupErrors.push(err);
    }
  }
  if (primaryError !== null) {
    throw asError(primaryError.value, "Slash-commands test body failed.");
  }
  if (cleanupErrors.length === 1) {
    throw asError(cleanupErrors[0], `Failed to clean up slash-commands test environment at ${root}`);
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, `Failed to clean up slash-commands test environment at ${root}`);
  }
}

const OkReplySchema = z.object({
  supported: z.boolean(),
  commands: z.array(z.object({
    name: z.string(), description: z.string(), argumentHint: z.string().nullable(), aliases: z.array(z.string()), builtin: z.boolean(),
  })),
  fetchedAt: z.union([z.string(), z.number()]).nullable().optional(),
});
export type OkReply = z.infer<typeof OkReplySchema>;

/** The 200 answer, parsed; fails the test on any other status. */
export function okReply(reply: SlashReply): OkReply {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return OkReplySchema.parse(reply.body);
}

interface CommandLike {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string | null;
  readonly aliases: readonly string[];
  readonly builtin: boolean;
}

/** The five fields #449 names for each command, sorted by name, so extra fields and ordering do not matter. */
export function commandFields(commands: readonly CommandLike[]): readonly ProbeCommand[] {
  return commands
    .map((item) => ({ name: item.name, description: item.description, argumentHint: item.argumentHint ?? "", aliases: [...item.aliases], builtin: item.builtin }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const DictionariesSchema = z.object({
  zhCnMessages: z.record(z.string(), z.unknown()),
  enMessages: z.record(z.string(), z.unknown()),
});

/**
 * Asserts the reply is not 200 and carries an error code that is new in #449, registered in packages/contract
 * (ALL_ERROR_CODES and its dictionary key), with non-empty text in both the zh-CN and en dictionaries.
 */
export async function expectNewRegisteredErrorCode(reply: SlashReply): Promise<string> {
  expect(reply.status, JSON.stringify(reply.body)).not.toBe(200);
  const { code } = z.object({ code: z.string() }).parse(reply.body);
  expect(ERROR_CODES_BEFORE_449, `${code} already existed before #449`).not.toContain(code);
  const registered: readonly string[] = ALL_ERROR_CODES;
  expect(registered, `${code} is not registered in packages/contract`).toContain(code);
  const key = new Map<string, string>(Object.entries(ALL_ERROR_MESSAGE_I18N_KEYS)).get(code) ?? "";
  expect(key, `${code} has no dictionary key in ALL_ERROR_MESSAGE_I18N_KEYS`).not.toBe("");
  const i18nEntry = pathToFileURL(resolve(import.meta.dirname, "../../../packages/i18n/src/index.ts")).href;
  const loaded: unknown = await import(i18nEntry);
  const dictionaries = DictionariesSchema.parse(typeof loaded === "object" && loaded !== null ? { ...loaded } : {});
  expect(z.string().trim().min(1).safeParse(dictionaries.zhCnMessages[key]).success, `zh-CN text for ${key}`).toBe(true);
  expect(z.string().trim().min(1).safeParse(dictionaries.enMessages[key]).success, `en text for ${key}`).toBe(true);
  return code;
}

/** True while `pid` is a live (not zombie) process on Linux or macOS. */
export function isProcessRunning(pid: number): boolean {
  return isProcessAlive(pid);
}

const InitializeRequestSchema = z.object({
  type: z.literal("control_request"),
  request_id: z.string().min(1),
  request: z.object({ subtype: z.literal("initialize") }),
});

/** The only fake `claude` start recorded; fails the test when there is not exactly one. */
export function onlyRun(runs: readonly ClaudeRun[]): ClaudeRun {
  expect(runs, "fake claude starts").toHaveLength(1);
  const [run] = runs;
  if (run === undefined) throw new Error("fake claude never started");
  return run;
}

/** stdin held exactly one line, an `initialize` control request, and no user message. */
export function expectOnlyInitializeOnStdin(run: ClaudeRun): void {
  const lines = run.stdin.filter((line) => line.trim() !== "");
  const types = lines.map((line) => z.object({ type: z.string() }).parse(parseJson(line, z.unknown())).type);
  expect(types).not.toContain("user");
  expect(lines).toHaveLength(1);
  expect(InitializeRequestSchema.safeParse(parseJson(lines[0] ?? "null", z.unknown())).success, lines[0]).toBe(true);
}

/** `fetchedAt` is present and reads as a point in time. */
export function expectFetchedAtIsTime(reply: OkReply): void {
  expect(reply.fetchedAt ?? null).not.toBeNull();
  expect(Number.isNaN(new Date(reply.fetchedAt ?? "").getTime())).toBe(false);
}

/** An exec call that starts `claude` (directly or through a wrapper). */
export function startsClaude(call: ExecCall): boolean {
  return call.argv.some((arg) => /(^|[\s/])claude(\s|$)/u.test(arg));
}

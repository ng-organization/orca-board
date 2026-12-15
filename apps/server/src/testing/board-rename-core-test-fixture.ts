import { writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { fakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";

// Fake herdr-core for the conversation-name tests (#459) and the pin tests (#563). It lives in the test process
// and talks newline JSON-RPC over loopback TCP; the `hc` the backend spawns is a relay script piping stdin/stdout
// to it. It keeps every terminal's labels, applies `terminal.label` the way `hc schema` (0.1.23) says (`key=`
// removes a key), pushes the whole label map as a `labels` event afterwards, and logs every label call.
// `failLabels` makes label writes to some terminals answer a herdr-core error and change nothing;
// `setMachineState` makes a remote machine unreachable, and label writes to its terminals then fail the same way.

/**
 * One terminal. `address` may carry a machine prefix (`box2/t1`); `name` is herdr-core's own name. `program` is
 * what runs in it: Claude Code (the default) or a bare interactive shell, which the board lists as a plain terminal.
 */
export interface NameTerminalSpec {
  readonly address: string;
  readonly name: string | null;
  readonly cwd: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly program?: "claude" | "shell";
}

/** A `terminal.label` call as herdr-core received it (failed ones included). */
export interface LabelCall {
  readonly terminal: string;
  readonly labels: Readonly<Record<string, string>>;
}

interface Held {
  readonly spec: NameTerminalSpec;
  readonly born: number;
  labels: Record<string, string>;
}

interface Client {
  readonly socket: Socket;
  buffered: string;
  listening: boolean;
}

type Reply = { readonly result: unknown } | { readonly error: { readonly code: number; readonly message: string; readonly data: { readonly kind: string } } };
type Handler = (req: { readonly params: Readonly<Record<string, unknown>>; readonly client: Client }) => Reply;

const BORN_MS = Date.parse("2026-12-10T09:00:00.000Z");
const RequestSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
const LabelParamsSchema = z.object({ terminal: z.string(), labels: z.record(z.string(), z.string()) });

function coreError(code: number, kind: string): Reply {
  return { error: { code, message: kind, data: { kind } } };
}

function asRecord(held: Held): Record<string, unknown> {
  const { spec } = held;
  const shell = spec.program === "shell";
  const command = shell ? "zsh" : "claude";
  return {
    address: spec.address, name: spec.name, parent: null, labels: { ...held.labels }, cwd: spec.cwd, argv: [command],
    state: "live", created_ms: held.born, title: "", pid: 7_100 + (held.born - BORN_MS) / 1_000, turn: shell ? 0 : 1, reported: !shell,
    status: shell ? null : { state: "idle", app: "claude-code" }, status_ms: shell ? null : held.born + 30_000,
    foreground: { pid: 7_500 + (held.born - BORN_MS) / 1_000, name: command, argv: [command], cwd: spec.cwd },
  };
}

export class FakeNameCore {
  readonly labelCalls: LabelCall[] = [];
  private readonly held = new Map<string, Held>();
  private readonly clients = new Set<Client>();
  private readonly failures = new Map<string, { readonly code: number; readonly kind: string }>();
  private readonly unreachableMachines = new Set<string>();
  private readonly listener: Server;
  private readonly machines: readonly string[];
  private readonly handlers: Readonly<Record<string, Handler>>;
  private port = 0;
  private seq = 1;

  private constructor(specs: readonly NameTerminalSpec[], machines: readonly string[]) {
    specs.forEach((spec, i) => { this.held.set(spec.address, { spec, born: BORN_MS + i * 1_000, labels: { ...(spec.labels ?? {}) } }); });
    this.machines = machines;
    this.listener = createServer((socket) => { this.attach(socket); });
    this.handlers = {
      "hello": () => ({ result: { core: { id: "rename-core-id", name: "rename-core" }, version: "0.1.23" } }),
      "events.subscribe": ({ client }) => { client.listening = true; return { result: { seq: this.seq, terminals: this.list(), channel: null } }; },
      "terminal.list": () => ({ result: { terminals: this.list(), hidden_finished: 0, machines: this.machineViews() } }),
      "machine.list": () => ({ result: { machines: this.machineViews() } }),
      "terminal.get": ({ params }) => this.getOne(params["terminal"]),
      "terminal.read": () => ({ result: { text: "", complete: true, how: "screen", why: null } }),
      "terminal.label": ({ params }) => this.label(params),
      "machine.exec": () => ({ result: fakeHcExecWireResult({ code: 128 }) }),
    };
  }

  /** Starts listening on a free loopback port. `machines` are remote machines, all shown as connected. */
  static async start(specs: readonly NameTerminalSpec[], machines: readonly string[]): Promise<FakeNameCore> {
    const core = new FakeNameCore(specs, machines);
    await new Promise<void>((done) => { core.listener.listen(0, "127.0.0.1", done); });
    const bound = core.listener.address();
    if (bound === null || typeof bound === "string") throw new Error("fake herdr-core has no TCP port");
    core.port = bound.port;
    return core;
  }

  /** Writes the relay the backend runs as `hc` (ORCA_HC_BIN) into `dir` and returns its path. */
  relayIn(dir: string): string {
    const path = join(dir, "hc-name-relay");
    const body = `#!/usr/bin/env node\nimport { connect } from "node:net";\nconst s = connect({ host: "127.0.0.1", port: ${String(this.port)} });\n`
      + "process.stdin.pipe(s).pipe(process.stdout);\ns.on('close', () => process.exit(0));\ns.on('error', () => process.exit(1));\n";
    writeFileSync(path, body, { encoding: "utf8", mode: 0o755 });
    return path;
  }

  /** The labels herdr-core holds for `address` right now. */
  labelsOf(address: string): Readonly<Record<string, string>> {
    return { ...this.mustFind(address).labels };
  }

  /** Another client (Herdr, `hc label`) replaces the terminal's whole label map: subscribers get a `labels` event. */
  setLabelsElsewhere(address: string, labels: Readonly<Record<string, string>>): void {
    const held = this.mustFind(address);
    held.labels = { ...labels };
    this.push("labels", address, { labels: { ...held.labels } });
  }

  /** Simulates a terminal closing and disappearing from herdr-core: subscribers get a `removed` event. */
  removeTerminal(address: string): void {
    this.mustFind(address);
    this.held.delete(address);
    this.push("removed", address, {});
  }

  /** From now on every `terminal.label` aimed at `address` answers this herdr-core error and changes nothing. */
  failLabels(address: string, code: number, kind: string): void {
    this.failures.set(address, { code, kind });
  }

  /**
   * From now on `machine.list` shows `machine` in `state`. While it is not `connected`, its terminals stay listed
   * and every `terminal.label` aimed at one of them answers herdr-core's `unavailable` error and changes nothing.
   */
  setMachineState(machine: string, state: "connected" | "unreachable"): void {
    if (state === "connected") this.unreachableMachines.delete(machine);
    else this.unreachableMachines.add(machine);
  }

  async close(): Promise<void> {
    for (const client of this.clients) client.socket.destroy();
    await new Promise<void>((done) => { this.listener.close(() => { done(); }); });
  }

  private mustFind(address: string): Held {
    const held = this.held.get(address);
    if (held === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    return held;
  }

  private list(): Record<string, unknown>[] {
    return [...this.held.values()].map(asRecord);
  }

  private machineViews(): Record<string, unknown>[] {
    return this.machines.map((name) => ({
      name, target: "ssh", id: `${name}-id`, host: `${name}.invalid`, session: null, version: "0.1.23",
      state: this.unreachableMachines.has(name) ? "unreachable" : "connected",
    }));
  }

  private getOne(target: unknown): Reply {
    const held = typeof target === "string" ? this.held.get(target) : undefined;
    return held === undefined ? coreError(-32000, "not_found") : { result: asRecord(held) };
  }

  private label(params: Readonly<Record<string, unknown>>): Reply {
    const parsed = LabelParamsSchema.safeParse(params);
    if (!parsed.success) return coreError(-32602, "invalid_params");
    const { terminal, labels } = parsed.data;
    this.labelCalls.push({ terminal, labels: { ...labels } });
    const failure = this.failures.get(terminal);
    if (failure !== undefined) return coreError(failure.code, failure.kind);
    const slash = terminal.indexOf("/");
    if (slash > 0 && this.unreachableMachines.has(terminal.slice(0, slash))) return coreError(-32000, "unavailable");
    const held = this.held.get(terminal);
    if (held === undefined) return coreError(-32000, "not_found");
    for (const [key, value] of Object.entries(labels)) {
      if (value === "") Reflect.deleteProperty(held.labels, key);
      else held.labels[key] = value;
    }
    queueMicrotask(() => { this.push("labels", terminal, { labels: { ...held.labels } }); });
    return { result: asRecord(held) };
  }

  private attach(socket: Socket): void {
    const client: Client = { socket, buffered: "", listening: false };
    this.clients.add(client);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { this.receive(client, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.clients.delete(client); });
  }

  private receive(client: Client, chunk: string): void {
    const lines = (client.buffered + chunk).split("\n");
    client.buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      const req = parseJson(line, RequestSchema);
      const handler = this.handlers[req.method];
      const reply = handler === undefined ? coreError(-32601, "method_not_found") : handler({ params: req.params ?? {}, client });
      if (req.id !== undefined && !client.socket.destroyed) client.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...reply })}\n`);
    }
  }

  private push(type: string, terminal: string, data: unknown): void {
    this.seq += 1;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: this.seq, type, terminal, data } })}\n`;
    for (const client of this.clients) if (client.listening && !client.socket.destroyed) client.socket.write(line);
  }
}

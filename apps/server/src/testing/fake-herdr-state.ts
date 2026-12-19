import { fakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  AttachParamsSchema,
  LabelParamsSchema,
  ResizeParamsSchema,
  RunParamsSchema,
  asParamsRecord,
  assertValidDimension,
  rpcErr,
  rpcOk,
  sendResizeFrame,
  type FakeClientState,
  type FakeHerdrCallRecord,
  type FakeHerdrMachineSpec,
  type FakeHerdrServerOptions,
  type FakeHerdrTerminalSpec,
  type FakeRpcMethodHandler,
  type RpcOutcome,
} from "./fake-herdr-protocol.ts";

interface MutableTerminal {
  readonly address: string;
  readonly name: string | null;
  readonly argv: string[];
  readonly cwd: string;
  readonly createdMs: number;
  readonly pid: number;
  readonly screen: string;
  labels: Record<string, string>;
  state: "live" | "finished";
  finishedMs: number | null;
  cols: number;
  rows: number;
  turn: number;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const BASE_CREATED_MS = Date.parse("2026-12-10T09:00:00.000Z");
const SUPPORTED_METHODS = [
  "hello", "events.subscribe", "terminal.list", "machine.list",
  "terminal.get", "terminal.read", "terminal.send", "terminal.interrupt",
  "terminal.run", "terminal.kill", "terminal.resize", "terminal.label",
  "terminal.attach", "machine.exec",
] as const;

function buildTerminal(input: {
  readonly address: string;
  readonly name: string | null;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly createdMs: number;
  readonly pid: number;
  readonly screen?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly cols?: number;
  readonly rows?: number;
}): MutableTerminal {
  return {
    address: input.address,
    name: input.name,
    argv: [...(input.argv ?? ["zsh"])],
    cwd: input.cwd ?? process.cwd(),
    createdMs: input.createdMs,
    pid: input.pid,
    screen: input.screen ?? "",
    labels: { ...(input.labels ?? {}) },
    state: "live",
    finishedMs: null,
    cols: input.cols ?? DEFAULT_COLS,
    rows: input.rows ?? DEFAULT_ROWS,
    turn: 0,
  };
}

function toTerminalWire(t: MutableTerminal): Record<string, unknown> {
  return {
    address: t.address, name: t.name, parent: null, labels: { ...t.labels },
    argv: [...t.argv], cwd: t.cwd, state: t.state, created_ms: t.createdMs,
    finished_ms: t.finishedMs, exit_code: null, signal: null, reason: null,
    pid: t.pid, title: "", cols: t.cols, rows: t.rows, turn: t.turn,
    reported: false, status: null, status_ms: null,
  };
}
const toMachineWire = (m: FakeHerdrMachineSpec): Record<string, unknown> => ({
  name: m.name, target: "ssh", id: `${m.name}-id`, host: `${m.name}.invalid`,
  session: null, version: "0.1.23", state: m.state ?? "connected", since_ms: null, why: null,
});

const notFound = (): RpcOutcome => rpcErr(-32000, "not_found", { kind: "not_found" });
const invalidParams = (): RpcOutcome => rpcErr(-32602, "invalid_params", { kind: "invalid_params" });

export interface FakeStateCallbacks {
  readonly onResizeNotify?: (terminalId: string, cols: number, rows: number) => void;
}

export class FakeHerdrState {
  readonly allowFramed: boolean;
  private readonly terminals = new Map<string, MutableTerminal>();
  private readonly machines: readonly FakeHerdrMachineSpec[];
  private readonly handlers = new Map<string, FakeRpcMethodHandler>();
  private readonly calls: FakeHerdrCallRecord[] = [];
  private readonly onResizeNotify: ((terminalId: string, cols: number, rows: number) => void) | undefined;
  private seq = 0;
  private nextTerminalNum = 1;

  constructor(options: FakeHerdrServerOptions, callbacks: FakeStateCallbacks = {}) {
    this.allowFramed = options.framed === true;
    this.machines = options.machines ?? [];
    this.onResizeNotify = callbacks.onResizeNotify;
    for (const [index, spec] of (options.terminals ?? []).entries()) {
      this.terminals.set(spec.address, this.fromSpec(spec, index));
    }
    for (const [method, handler] of Object.entries(options.handlers ?? {})) {
      this.handlers.set(method, handler);
    }
  }

  private fromSpec(spec: FakeHerdrTerminalSpec, index: number): MutableTerminal {
    const cols = assertValidDimension(spec.cols, "cols");
    const rows = assertValidDimension(spec.rows, "rows");
    return buildTerminal({
      address: spec.address,
      name: spec.name ?? null,
      createdMs: BASE_CREATED_MS + index,
      pid: 10_000 + index,
      ...(spec.screen !== undefined ? { screen: spec.screen } : {}),
      ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
      ...(cols !== undefined ? { cols } : {}),
      ...(rows !== undefined ? { rows } : {}),
    });
  }

  recordCall(method: string, params: unknown): void {
    this.calls.push({ method, params });
  }

  getCalls(): readonly FakeHerdrCallRecord[] {
    return [...this.calls];
  }

  getHandler(method: string): FakeRpcMethodHandler | undefined {
    return this.handlers.get(method);
  }

  setHandler(method: string, handler: FakeRpcMethodHandler | undefined): void {
    if (handler === undefined) this.handlers.delete(method);
    else this.handlers.set(method, handler);
  }

  updateTerminalSize(address: string, cols: number, rows: number): void {
    const terminal = this.terminals.get(address);
    if (terminal === undefined) return;
    terminal.cols = cols;
    terminal.rows = rows;
  }

  advanceEventSeq(event: unknown): unknown {
    if (typeof event === "object" && event !== null && "seq" in event && typeof event.seq === "number" && Number.isInteger(event.seq) && event.seq >= 0) {
      this.seq = Math.max(this.seq + 1, event.seq);
      return event;
    }
    this.seq += 1;
    if (typeof event === "object" && event !== null) {
      return { ...event, seq: this.seq };
    }
    return event;
  }

  dispatchDefault(client: FakeClientState, method: string, params: unknown): RpcOutcome {
    const r = asParamsRecord(params);
    switch (method) {
      case "hello": return this.handleHello(r);
      case "events.subscribe": return this.handleSubscribe(client, r);
      case "terminal.list": return rpcOk({ terminals: this.listTerminals(), hidden_finished: 0, machines: this.listMachines() });
      case "machine.list": return rpcOk({ machines: this.listMachines() });
      case "terminal.get": return this.handleGet(r["terminal"]);
      case "terminal.read": return this.handleRead(r["terminal"]);
      case "terminal.send": return this.handleSend(r["terminal"]);
      case "terminal.interrupt": return this.handleInterrupt(r["terminal"]);
      case "terminal.run": return this.handleRun(r);
      case "terminal.kill": return this.handleKill(r["terminal"]);
      case "terminal.resize": return this.handleResize(r);
      case "terminal.label": return this.handleLabel(r);
      case "terminal.attach": return this.handleAttach(client, r);
      case "machine.exec": return rpcOk(fakeHcExecWireResult());
      default: return rpcErr(-32601, `unknown method "${method}"`, { kind: "unknown_method" });
    }
  }

  private listTerminals(): Record<string, unknown>[] {
    return [...this.terminals.values()].map(toTerminalWire);
  }

  private listMachines(): Record<string, unknown>[] {
    return this.machines.map(toMachineWire);
  }

  private lookup(target: unknown): MutableTerminal | undefined {
    return typeof target === "string" ? this.terminals.get(target) : undefined;
  }

  private allocateAddress(): string {
    while (this.terminals.has(`t${String(this.nextTerminalNum)}`)) this.nextTerminalNum += 1;
    const address = `t${String(this.nextTerminalNum)}`;
    this.nextTerminalNum += 1;
    return address;
  }

  private handleHello(params: Readonly<Record<string, unknown>>): RpcOutcome {
    return rpcOk({
      core: { id: "fake-herdr-core", name: "fake-herdr-core" },
      framed: this.allowFramed && params["framed"] === true,
      version: "0.1.23",
      generation: 1,
      features: ["framed", "attach", "events", "resize_notifications"],
      methods: SUPPORTED_METHODS,
    });
  }

  private handleSubscribe(client: FakeClientState, params: Readonly<Record<string, unknown>>): RpcOutcome {
    const only = typeof params["terminal"] === "string" ? params["terminal"] : null;
    if (only !== null && !this.terminals.has(only)) return notFound();
    const channel = client.framed ? client.nextChannel++ : null;
    client.subscribed = true;
    client.subChannel = channel;
    client.subTerminal = only;
    const terminals = this.listTerminals().filter((item) => only === null || item["address"] === only);
    return rpcOk({ seq: this.seq, terminals, channel });
  }

  private handleGet(target: unknown): RpcOutcome {
    const terminal = this.lookup(target);
    return terminal === undefined ? notFound() : rpcOk(toTerminalWire(terminal));
  }

  private handleRead(target: unknown): RpcOutcome {
    const terminal = this.lookup(target);
    return terminal === undefined ? notFound() : rpcOk({ text: terminal.screen, complete: true, how: "screen", why: null });
  }

  private handleSend(target: unknown): RpcOutcome {
    const terminal = this.lookup(target);
    if (terminal === undefined) return notFound();
    terminal.turn += 1;
    return rpcOk({ started: true, status: "ok", turn: terminal.turn });
  }

  private handleInterrupt(target: unknown): RpcOutcome {
    return this.lookup(target) === undefined ? notFound() : rpcOk({ outcome: "interrupted", key: "ctrl+c" });
  }

  private handleRun(params: Readonly<Record<string, unknown>>): RpcOutcome {
    const parsed = RunParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const address = this.allocateAddress();
    const created = buildTerminal({
      address,
      name: parsed.data.name ?? null,
      createdMs: Date.now(),
      pid: 20_000 + this.nextTerminalNum,
      ...(parsed.data.argv !== undefined ? { argv: parsed.data.argv } : {}),
      ...(parsed.data.cwd !== undefined ? { cwd: parsed.data.cwd } : {}),
      ...(parsed.data.labels !== undefined ? { labels: parsed.data.labels } : {}),
    });
    this.terminals.set(address, created);
    return rpcOk(toTerminalWire(created));
  }

  private handleKill(target: unknown): RpcOutcome {
    const terminal = this.lookup(target);
    if (terminal === undefined) return notFound();
    terminal.state = "finished";
    terminal.finishedMs = Date.now();
    return rpcOk(toTerminalWire(terminal));
  }

  private handleResize(params: Readonly<Record<string, unknown>>): RpcOutcome {
    const parsed = ResizeParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const terminal = this.lookup(parsed.data.terminal);
    if (terminal === undefined) return notFound();
    terminal.cols = parsed.data.cols;
    terminal.rows = parsed.data.rows;
    const { address, cols, rows } = terminal;
    return rpcOk(toTerminalWire(terminal), () => { this.onResizeNotify?.(address, cols, rows); });
  }

  private handleLabel(params: Readonly<Record<string, unknown>>): RpcOutcome {
    const parsed = LabelParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const terminal = this.lookup(parsed.data.terminal);
    if (terminal === undefined) return notFound();
    for (const [key, value] of Object.entries(parsed.data.labels)) {
      if (value === "") Reflect.deleteProperty(terminal.labels, key);
      else terminal.labels[key] = value;
    }
    return rpcOk(toTerminalWire(terminal));
  }

  private handleAttach(client: FakeClientState, params: Readonly<Record<string, unknown>>): RpcOutcome {
    if (!client.framed) return rpcErr(-32000, "usage", { kind: "usage" });
    const parsed = AttachParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const terminal = this.lookup(parsed.data.terminal);
    if (terminal === undefined) return notFound();
    const observe = parsed.data.observe === true;
    const resized = !observe && parsed.data.cols !== undefined && parsed.data.rows !== undefined
      && (parsed.data.cols !== terminal.cols || parsed.data.rows !== terminal.rows);
    if (resized && parsed.data.cols !== undefined && parsed.data.rows !== undefined) {
      terminal.cols = parsed.data.cols;
      terminal.rows = parsed.data.rows;
    }
    const channel = client.nextChannel;
    client.nextChannel += 1;
    const resizeNotifications = parsed.data.resize_notifications === true;
    client.attaches.set(channel, { terminalId: terminal.address, resizeNotifications, observe });
    const { address, cols, rows } = terminal;
    const after = resized
      ? (): void => { this.onResizeNotify?.(address, cols, rows); }
      : resizeNotifications ? (): void => { sendResizeFrame(client, channel, cols, rows); } : undefined;
    return rpcOk({ channel, resize_notifications: resizeNotifications, automatic_input: true, terminal: toTerminalWire(terminal) }, after);
  }
}

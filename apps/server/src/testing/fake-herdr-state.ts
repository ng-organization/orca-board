import { fakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrMachineState } from "../adapters/herdr-types.ts";
import type { FakeHerdrAttachManager } from "./fake-herdr-attach.ts";
import {
  AttachParamsSchema,
  LabelParamsSchema,
  ResizeParamsSchema,
  RunParamsSchema,
  asParamsRecord,
  rpcErr,
  rpcOk,
  type FakeClientState,
  type FakeHerdrCallRecord,
  type FakeHerdrServerOptions,
  type FakeHerdrTerminalSpec,
  type FakeRpcMethodHandler,
  type FakeTerminalPatch,
  type RpcErrorBody,
  type RpcOutcome,
} from "./fake-herdr-protocol.ts";
import {
  FakeHerdrStore,
  applyTerminalPatch,
  buildTerminalFromSpec,
  toTerminalWire,
} from "./fake-herdr-wire.ts";

const SUPPORTED_METHODS = [
  "hello", "events.subscribe", "terminal.list", "machine.list",
  "terminal.get", "terminal.read", "terminal.send", "terminal.interrupt",
  "terminal.run", "terminal.kill", "terminal.resize", "terminal.label",
  "terminal.attach", "machine.exec",
] as const;

const notFound = (): RpcOutcome => rpcErr(-32000, "not_found", { kind: "not_found" });
const invalidParams = (): RpcOutcome => rpcErr(-32602, "invalid_params", { kind: "invalid_params" });

interface StateCallbacks {
  readonly onEmitEvent: (event: unknown) => void;
  readonly onResizeBroadcast: (terminalId: string, cols: number, rows: number) => void;
}

export class FakeHerdrState {
  readonly allowFramed: boolean;
  private readonly options: FakeHerdrServerOptions;
  private readonly callbacks: StateCallbacks;
  private readonly store: FakeHerdrStore;
  private readonly handlers = new Map<string, FakeRpcMethodHandler>();
  private readonly calls: FakeHerdrCallRecord[] = [];
  private attachManager: FakeHerdrAttachManager | null = null;

  constructor(options: FakeHerdrServerOptions, callbacks: StateCallbacks) {
    this.options = options;
    this.callbacks = callbacks;
    this.allowFramed = options.framed === true;
    this.store = new FakeHerdrStore({
      terminals: options.terminals,
      machines: options.machines,
      stripPrefix: options.stripAttachMachinePrefix === true,
      matchByName: options.matchTerminalByName === true,
    });
    for (const [method, handler] of Object.entries(options.handlers ?? {})) {
      this.handlers.set(method, handler);
    }
  }

  bindAttachManager(manager: FakeHerdrAttachManager): void { this.attachManager = manager; }
  recordCall(method: string, params: unknown): void { this.calls.push({ method, params }); }
  getCalls(): readonly FakeHerdrCallRecord[] { return [...this.calls]; }
  getHandler(method: string): FakeRpcMethodHandler | undefined { return this.handlers.get(method); }
  setHandler(method: string, handler: FakeRpcMethodHandler | undefined): void {
    if (handler === undefined) this.handlers.delete(method);
    else this.handlers.set(method, handler);
  }

  readTerminalLabels(address: string): Readonly<Record<string, string>> {
    return { ...this.store.mustGetTerminal(address).labels };
  }

  readTerminalSize(address: string): { readonly cols: number; readonly rows: number } {
    const t = this.store.mustGetTerminal(address);
    return { cols: t.cols, rows: t.rows };
  }

  replaceTerminals(specs: readonly FakeHerdrTerminalSpec[]): void { this.store.replaceTerminals(specs); }

  upsertTerminal(spec: FakeHerdrTerminalSpec, emitCreated = false): Record<string, unknown> {
    const created = buildTerminalFromSpec(spec, this.store.terminals.size);
    this.store.terminals.set(spec.address, created);
    const wire = toTerminalWire(created);
    if (emitCreated) this.callbacks.onEmitEvent({ type: "created", terminal: spec.address, data: wire });
    return wire;
  }

  patchTerminal(address: string, patch: FakeTerminalPatch): Record<string, unknown> {
    const terminal = this.store.mustGetTerminal(address);
    applyTerminalPatch(terminal, patch);
    return toTerminalWire(terminal);
  }

  setTerminalLabels(address: string, labels: Readonly<Record<string, string>>, emitLabelsEvent = false): void {
    const terminal = this.store.mustGetTerminal(address);
    terminal.labels = { ...labels };
    if (emitLabelsEvent) {
      this.callbacks.onEmitEvent({ type: "labels", terminal: address, data: { labels: { ...terminal.labels } } });
    }
  }

  applyResize(address: string, cols: number, rows: number, fromClientFrame: boolean): void {
    const terminal = this.store.terminals.get(address);
    if (terminal === undefined) return;
    terminal.cols = cols;
    terminal.rows = rows;
    if (fromClientFrame) this.options.onAttachResize?.(address, cols, rows);
    this.callbacks.onResizeBroadcast(address, cols, rows);
    if (this.options.emitSizeEventOnResize === true) {
      this.callbacks.onEmitEvent({ type: "size", terminal: address, data: { cols, rows } });
    }
  }

  resizeTerminal(address: string, cols: number, rows: number): void {
    this.store.mustGetTerminal(address);
    this.applyResize(address, cols, rows, false);
  }

  exitTerminal(address: string, exitCode: number): void {
    const terminal = this.store.mustGetTerminal(address);
    const finishedMs = Date.now();
    Object.assign(terminal, { state: "finished", finishedMs, exitCode, reason: "exited" });
    const reason = { exit_code: exitCode, finished_ms: finishedMs, reason: "exited", signal: null };
    this.attachManager?.closeTerminalAttaches(address, Buffer.from(JSON.stringify(reason), "utf8"));
    this.callbacks.onEmitEvent({ type: "finished", terminal: address, data: reason });
  }

  removeTerminal(address: string, emitRemoved = false): void {
    this.store.mustGetTerminal(address);
    this.store.terminals.delete(address);
    if (emitRemoved) this.callbacks.onEmitEvent({ type: "removed", terminal: address, data: {} });
  }

  getMachineState(name: string): HerdrMachineState | undefined { return this.store.getMachineState(name); }
  setMachineState(name: string, state: HerdrMachineState): void { this.store.setMachineState(name, state); }
  advanceEventSeq(event: unknown): unknown { return this.store.advanceEventSeq(event); }

  dispatchDefault(client: FakeClientState, method: string, params: unknown): RpcOutcome {
    const r = asParamsRecord(params);
    switch (method) {
      case "hello": return this.handleHello(r);
      case "events.subscribe": return this.handleSubscribe(client, r);
      case "terminal.list":
        this.options.onMachineListServed?.();
        return rpcOk({ terminals: this.store.listTerminals(), hidden_finished: 0, machines: this.store.listMachines() });
      case "machine.list":
        this.options.onMachineListServed?.();
        return rpcOk({ machines: this.store.listMachines() });
      case "terminal.get": return this.handleGet(r["terminal"]);
      case "terminal.read": return this.handleRead(r["terminal"]);
      case "terminal.send": return this.handleSend(r["terminal"]);
      case "terminal.interrupt":
        return this.store.lookup(r["terminal"]) === undefined ? notFound() : rpcOk({ outcome: "interrupted", key: "ctrl+c" });
      case "terminal.run": return this.handleRun(r);
      case "terminal.kill": return this.handleKill(r["terminal"]);
      case "terminal.resize": return this.handleResize(r);
      case "terminal.label": return this.handleLabel(r);
      case "terminal.attach": return this.handleAttach(client, r);
      case "machine.exec":
        return rpcOk(
          this.options.defaultExecExitCode === undefined
            ? fakeHcExecWireResult()
            : fakeHcExecWireResult({ code: this.options.defaultExecExitCode }),
        );
      default: return rpcErr(-32601, `unknown method "${method}"`, { kind: "unknown_method" });
    }
  }

  private handleHello(params: Readonly<Record<string, unknown>>): RpcOutcome {
    return rpcOk({
      core: this.options.coreInfo ?? { id: "fake-herdr-core", name: "fake-herdr-core" },
      framed: this.allowFramed && params["framed"] === true,
      version: "0.1.23", generation: 1,
      features: ["framed", "attach", "events", "resize_notifications"],
      methods: [...new Set([...SUPPORTED_METHODS, ...this.handlers.keys()])],
    });
  }

  private handleSubscribe(client: FakeClientState, params: Readonly<Record<string, unknown>>): RpcOutcome {
    const hasFilter = typeof params["terminal"] === "string";
    const matched = hasFilter ? this.store.lookup(params["terminal"]) : undefined;
    if (hasFilter && matched === undefined) return notFound();
    const only = matched?.address ?? null;
    const channel = client.framed ? client.nextChannel++ : null;
    Object.assign(client, { subscribed: true, subChannel: channel, subTerminal: only });
    const terminals = this.store.listTerminals().filter((item) => only === null || item["address"] === only);
    return rpcOk({ seq: this.store.seq, terminals, channel });
  }

  private handleGet(target: unknown): RpcOutcome {
    const t = this.store.lookup(target);
    return t === undefined ? notFound() : rpcOk(toTerminalWire(t));
  }

  private handleRead(target: unknown): RpcOutcome {
    const t = this.store.lookup(target);
    return t === undefined ? notFound() : rpcOk({ text: t.screen, complete: true, how: "screen", why: null });
  }

  private handleSend(target: unknown): RpcOutcome {
    const t = this.store.lookup(target);
    if (t === undefined) return notFound();
    t.turn += 1;
    return rpcOk({ started: true, status: "ok", turn: t.turn });
  }

  private handleRun(params: Readonly<Record<string, unknown>>): RpcOutcome {
    const parsed = RunParamsSchema.safeParse(params);
    return parsed.success ? rpcOk(toTerminalWire(this.store.allocateRunTerminal(parsed.data))) : invalidParams();
  }

  private handleKill(target: unknown): RpcOutcome {
    const t = this.store.lookup(target);
    if (t === undefined) return notFound();
    t.state = "finished";
    t.finishedMs = Date.now();
    return rpcOk(toTerminalWire(t));
  }

  private handleResize(params: Readonly<Record<string, unknown>>): RpcOutcome {
    const parsed = ResizeParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const t = this.store.lookup(parsed.data.terminal);
    if (t === undefined) return notFound();
    t.cols = parsed.data.cols;
    t.rows = parsed.data.rows;
    const { address, cols, rows } = t;
    return rpcOk(toTerminalWire(t), () => { this.applyResize(address, cols, rows, false); });
  }

  private handleLabel(params: Readonly<Record<string, unknown>>): RpcOutcome {
    const parsed = LabelParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const hookError: RpcErrorBody | null = this.options.onLabelCall?.({
      terminal: parsed.data.terminal, labels: { ...parsed.data.labels },
    }) ?? null;
    if (hookError !== null) return { ok: false, error: hookError };
    const t = this.store.lookup(parsed.data.terminal);
    if (t === undefined) return notFound();
    for (const [k, v] of Object.entries(parsed.data.labels)) {
      if (v === "") Reflect.deleteProperty(t.labels, k);
      else t.labels[k] = v;
    }
    const after = this.options.emitLabelsOnWrite === true
      ? (): void => { this.callbacks.onEmitEvent({ type: "labels", terminal: t.address, data: { labels: { ...t.labels } } }); }
      : undefined;
    return rpcOk(toTerminalWire(t), after);
  }

  private handleAttach(client: FakeClientState, params: Readonly<Record<string, unknown>>): RpcOutcome {
    if (!client.framed) return rpcErr(-32000, "usage", { kind: "usage" });
    const parsed = AttachParamsSchema.safeParse(params);
    if (!parsed.success) return invalidParams();
    const t = this.store.lookup(parsed.data.terminal);
    if (t === undefined) return notFound();
    if (t.state === "finished") return rpcErr(-32000, `${t.address} has finished`, { kind: "finished" });
    const observe = parsed.data.observe === true;
    const resized = !observe && parsed.data.cols !== undefined && parsed.data.rows !== undefined
      && (parsed.data.cols !== t.cols || parsed.data.rows !== t.rows);
    if (resized && parsed.data.cols !== undefined && parsed.data.rows !== undefined) {
      t.cols = parsed.data.cols;
      t.rows = parsed.data.rows;
    }
    const channel = client.nextChannel++;
    const resizeNotifications = parsed.data.resize_notifications === true;
    const after = this.attachManager?.openAttach({
      client, channel, terminalId: t.address, rawParams: params, observe, resizeNotifications,
      cols: !observe && parsed.data.cols !== undefined ? parsed.data.cols : t.cols,
      rows: !observe && parsed.data.rows !== undefined ? parsed.data.rows : t.rows,
      resized,
    });
    return rpcOk({ channel, resize_notifications: resizeNotifications, automatic_input: true, terminal: toTerminalWire(t) }, after);
  }
}

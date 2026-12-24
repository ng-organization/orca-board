import {
  callInterruptTerminal, callPutTerminalFile, callSetTerminalLabels,
} from "./herdr-actions.ts";
import {
  callGetDoc, callReadFile, callWaitTerminal,
} from "./herdr-cross-machine-actions.ts";
import type {
  HerdrDocGetParams, HerdrDocGetResult, HerdrFileReadParams, HerdrFileReadResult,
  HerdrWaitParams, HerdrWaitResult,
} from "./herdr-cross-machine-types.ts";
import {
  HerdrRpcError, assertHerdrRpcMethodAllowed, type HerdrConnection, type HerdrConnectionOptions,
} from "./herdr-connection.ts";
import { createHerdrProcessScope, type HerdrProcessScope } from "./herdr-process-scope.ts";
import { HerdrFramedClient } from "./herdr-framed-client.ts";
import { HerdrEventDispatcher, HerdrReconnectWatchdog } from "./herdr-notifications.ts";
import { HerdrRemoteExecPool } from "./herdr-remote-exec-pool.ts";
import { buildConnectedSnapshot, connectFailureReason, fetchLocalCoreInfo } from "./herdr-sync.ts";
import {
  HerdrListResultSchema, HerdrMachineListResultSchema, HerdrSubscribeResultSchema,
  type HerdrAttachObserveParams, type HerdrAttachParams, type HerdrAttachSession,
  type HerdrClientHandlers, type HerdrClientPort, type HerdrExecResult,
  type HerdrFramedTerminalSyncResult, type HerdrInterruptParams, type HerdrInterruptResult,
  type HerdrListResult, type HerdrMachineView, type HerdrPutParams, type HerdrPutResult,
  type HerdrReadParams, type HerdrReadResult, type HerdrSetTerminalLabelsParams,
  type HerdrTerminal, type RemoteExecParams,
} from "./herdr-types.ts";
import { HerdrScreenConnections } from "./herdr-screen-connections.ts";
import type { ServerLogger } from "./logger.ts";

export interface HerdrClientOptions {
  readonly bin: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly reconnectInitialMs: number;
  readonly reconnectMaxMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly logger: ServerLogger;
  readonly openConnection?: (opts: HerdrConnectionOptions) => HerdrConnection;
  readonly processScope?: HerdrProcessScope;
  /** Optional doc name patterns for `events.subscribe`; omit for terminal stream (herdr-core 0.1.23 narrows the stream when `docs` is passed). */
  readonly docs?: readonly string[];
}

const RPC_CALL_TIMEOUT_MS = 10000;

class HerdrClientImpl implements HerdrClientPort {
  private readonly options: HerdrClientOptions;
  private readonly scope: HerdrProcessScope;
  private readonly openConn: (opts: HerdrConnectionOptions) => HerdrConnection;
  private readonly dispatcher: HerdrEventDispatcher;
  private readonly watchdog: HerdrReconnectWatchdog;
  private readonly remoteExecPool: HerdrRemoteExecPool;
  private readonly screenReads = new HerdrScreenConnections(() => this.openLabeledConnection("screen", {}));
  private readonly framedClientBySession = new WeakMap<HerdrAttachSession, HerdrFramedClient>();
  private handlers: HerdrClientHandlers | null = null;
  private eventsConn: HerdrConnection | null = null;
  private rpcConn: HerdrConnection | null = null;
  private docConn: HerdrConnection | null = null;
  private framedClient: HerdrFramedClient | null = null;
  private connected = false;
  private hasSyncedOnce = false;
  private generation = 0;

  constructor(options: HerdrClientOptions) {
    this.options = options;
    this.scope = options.processScope ?? createHerdrProcessScope();
    this.openConn = options.openConnection ?? ((opts) => this.scope.openConnection(opts));
    this.watchdog = new HerdrReconnectWatchdog({
      reconnectInitialMs: options.reconnectInitialMs,
      reconnectMaxMs: options.reconnectMaxMs,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs,
      logger: options.logger,
    });
    this.dispatcher = new HerdrEventDispatcher({
      logger: options.logger,
      isStale: (gen) => this.isStale(gen),
      getHandlers: () => this.handlers,
      listMachines: () => this.listMachines(),
      onActivity: (gen) => { this.armHeartbeat(gen); },
    });
    this.remoteExecPool = new HerdrRemoteExecPool({
      openConnection: (label, onClose) => this.openLabeledConnection(label, { onClose }),
      isStopped: () => this.scope.isClosed(),
      logger: options.logger,
    });
  }

  private isStale(gen: number): boolean {
    return this.scope.isClosed() || gen !== this.generation;
  }

  private setConnected(next: boolean): void {
    if (this.connected !== next) {
      this.connected = next;
      this.handlers?.onConnectionState?.(next);
    }
  }

  private armHeartbeat(gen: number): void {
    this.watchdog.resetHeartbeat(
      () => this.isStale(gen),
      () => { this.scheduleReconnect("heartbeat_timeout"); },
    );
  }

  private openLabeledConnection(
    label: string,
    extra: Pick<HerdrConnectionOptions, "onNotification" | "onClose">,
  ): HerdrConnection {
    return this.openConn({
      bin: this.options.bin, label, logger: this.options.logger,
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
      ...extra,
    });
  }

  private ensureRpcConnection(): HerdrConnection {
    if (this.rpcConn !== null && !this.rpcConn.isClosed()) return this.rpcConn;
    const created = this.openLabeledConnection("rpc", {
      onClose: (reason) => {
        if (this.rpcConn === created) this.rpcConn = null;
        if (!this.scope.isClosed()) this.options.logger.warn("herdr_rpc_connection_closed", { reason });
      },
    });
    this.rpcConn = created;
    return created;
  }

  private ensureDocConnection(): HerdrConnection {
    if (this.docConn !== null && !this.docConn.isClosed()) return this.docConn;
    const created = this.openLabeledConnection("doc", {
      onClose: (reason) => {
        if (this.docConn === created) this.docConn = null;
        if (!this.scope.isClosed()) this.options.logger.warn("herdr_doc_connection_closed", { reason });
      },
    });
    this.docConn = created;
    return created;
  }

  private ensureFramedClient(): HerdrFramedClient {
    if (this.framedClient !== null && !this.framedClient.isClosed()) return this.framedClient;
    const transportOpts = {
      bin: this.options.bin,
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
    };
    const created = new HerdrFramedClient({
      openTransport: (cbs) => this.scope.openRawTransport(transportOpts, cbs),
      createRpcError: (code, msg, data) => new HerdrRpcError(code, msg, data),
      assertMethodAllowed: (method) => { assertHerdrRpcMethodAllowed(method, false); },
      logger: this.options.logger,
      onClose: () => { if (this.framedClient === created) this.framedClient = null; },
    });
    this.framedClient = created;
    return created;
  }

  private async connectAndSync(gen: number): Promise<void> {
    if (this.eventsConn !== null) {
      const prev = this.eventsConn;
      this.eventsConn = null;
      await prev.close();
      if (this.isStale(gen)) return;
    }
    this.dispatcher.beginInitialSync();
    const rpcConn = this.ensureRpcConnection();
    const created = this.openLabeledConnection("events", {
      onNotification: (notification) => { this.dispatcher.handleNotification(notification, gen); },
      onClose: (reason) => {
        if (!this.isStale(gen)) {
          this.options.logger.warn("herdr_events_connection_closed", { reason });
          this.scheduleReconnect(reason);
        }
      },
    });
    this.eventsConn = created;

    const subscribeParams =
      this.options.docs !== undefined && this.options.docs.length > 0
        ? { docs: [...this.options.docs] }
        : {};
    const subResult = await created.call("events.subscribe", subscribeParams, HerdrSubscribeResultSchema, RPC_CALL_TIMEOUT_MS);
    if (this.isStale(gen)) return;
    this.armHeartbeat(gen);

    const listStartMs = Date.now();
    const listResult = await this.listTerminals(true);
    const listDurationMs = Date.now() - listStartMs;
    if (this.isStale(gen)) return;

    const helloResult = await fetchLocalCoreInfo(rpcConn, RPC_CALL_TIMEOUT_MS, this.options.logger);
    if (this.isStale(gen)) return;

    this.watchdog.resetBackoff();
    this.setConnected(true);
    const pending = this.dispatcher.takeBufferedAndFinishSync();
    await this.dispatcher.enqueue(gen, "snapshot", async () => {
      const source = this.hasSyncedOnce ? "reconnect" : "initial";
      const snapshot = buildConnectedSnapshot({
        source, seq: subResult.seq, terminals: subResult.terminals, listResult,
        helloResult, listDurationMs, logger: this.options.logger,
      });
      await this.handlers?.onSnapshot(snapshot);
      this.hasSyncedOnce = true;
      this.dispatcher.setLastDispatchedSeq(subResult.seq);
      await this.dispatcher.replayBuffered(gen, pending);
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.scope.isClosed()) return;
    this.dispatcher.reset();
    this.remoteExecPool.closeConversationConnections();
    this.setConnected(false);
    this.generation += 1;
    const gen = this.generation;
    this.watchdog.scheduleReconnect(reason, () => {
      if (this.isStale(gen)) return;
      this.connectAndSync(gen).catch((err: unknown) => {
        this.options.logger.warn("herdr_reconnect_failed", { reason: connectFailureReason(err, this.scope.isClosed()) });
        if (!this.isStale(gen)) this.scheduleReconnect("connect_failed");
      });
    });
  }

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    this.dispatcher.reset();
    this.generation += 1;
    const gen = this.generation;
    if (this.scope.isClosed()) return;
    try {
      await this.connectAndSync(gen);
    } catch (err: unknown) {
      this.options.logger.warn("herdr_initial_connect_failed", { reason: connectFailureReason(err, this.scope.isClosed()) });
      if (!this.isStale(gen)) this.scheduleReconnect("initial_connect_failed");
    }
  }

  async listTerminals(all = true): Promise<HerdrListResult> {
    return this.ensureRpcConnection().call("terminal.list", { all }, HerdrListResultSchema, RPC_CALL_TIMEOUT_MS);
  }

  async listMachines(): Promise<readonly HerdrMachineView[]> {
    const res = await this.ensureRpcConnection().call("machine.list", {}, HerdrMachineListResultSchema, RPC_CALL_TIMEOUT_MS);
    return res.machines;
  }

  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult> {
    return this.remoteExecPool.exec(params);
  }

  readTerminalScreen(params: HerdrReadParams): Promise<HerdrReadResult> {
    return this.screenReads.read(params);
  }

  putTerminalFile(params: HerdrPutParams): Promise<HerdrPutResult> {
    return callPutTerminalFile((l) => this.openLabeledConnection(l, {}), params);
  }

  interruptTerminal(params: HerdrInterruptParams): Promise<HerdrInterruptResult> {
    return callInterruptTerminal((l) => this.openLabeledConnection(l, {}), params);
  }

  async attachTerminal(params: HerdrAttachParams): Promise<HerdrAttachSession> {
    if (this.scope.isClosed()) throw new Error("herdr client is stopped");
    const client = this.ensureFramedClient();
    const session = await client.attach(params);
    this.framedClientBySession.set(session, client);
    return session;
  }

  attachTerminalObserve(params: HerdrAttachObserveParams): Promise<HerdrAttachSession> {
    return this.attachTerminal(params);
  }

  syncFramedTerminal(
    terminal: string,
    session?: HerdrAttachSession,
  ): Promise<HerdrFramedTerminalSyncResult> {
    if (this.scope.isClosed()) return Promise.reject(new Error("herdr client is stopped"));
    const client =
      session !== undefined ? (this.framedClientBySession.get(session) ?? null) : this.framedClient;
    if (client === null || client.isClosed()) {
      return Promise.reject(new Error("herdr framed client is closed"));
    }
    return client.pingTerminal(terminal);
  }

  setTerminalLabels(params: HerdrSetTerminalLabelsParams): Promise<HerdrTerminal> {
    if (this.scope.isClosed()) return Promise.reject(new Error("herdr client is stopped"));
    return callSetTerminalLabels(this.ensureRpcConnection(), params);
  }

  getDoc(params: HerdrDocGetParams): Promise<HerdrDocGetResult> {
    if (this.scope.isClosed()) return Promise.reject(new Error("herdr client is stopped"));
    return callGetDoc(this.ensureDocConnection(), params);
  }

  readFile(params: HerdrFileReadParams): Promise<HerdrFileReadResult> {
    if (this.scope.isClosed()) return Promise.reject(new Error("herdr client is stopped"));
    return callReadFile(this.ensureRpcConnection(), params);
  }

  waitTerminal(params: HerdrWaitParams): Promise<HerdrWaitResult> {
    if (this.scope.isClosed()) return Promise.reject(new Error("herdr client is stopped"));
    return callWaitTerminal((l) => this.openLabeledConnection(l, {}), params);
  }

  isConnected(): boolean {
    return this.connected;
  }

  async close(): Promise<void> {
    const scopeClose = this.scope.close();
    this.generation += 1;
    this.dispatcher.reset();
    this.watchdog.clear();
    this.setConnected(false);
    const closings: Promise<void>[] = this.remoteExecPool.closeAll();
    if (this.eventsConn !== null) closings.push(this.eventsConn.close());
    if (this.rpcConn !== null) closings.push(this.rpcConn.close());
    if (this.docConn !== null) closings.push(this.docConn.close());
    if (this.framedClient !== null) closings.push(this.framedClient.close());
    this.eventsConn = null;
    this.rpcConn = null;
    this.docConn = null;
    this.framedClient = null;
    closings.push(scopeClose);
    await Promise.all(closings);
  }
}

export function createHerdrClient(options: HerdrClientOptions): HerdrClientPort {
  return new HerdrClientImpl(options);
}

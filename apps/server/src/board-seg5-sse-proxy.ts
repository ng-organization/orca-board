import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { API_PREFIX } from "@orca-board/contract";

interface ReconnectRequestInfo {
  readonly afterSeq: string | null;
  readonly lastEventId: string | null;
}

interface SseDropGate {
  readonly nextRequestReady: Promise<ReconnectRequestInfo>;
  readonly release: () => void;
}

interface RequestPathGate {
  readonly drained: Promise<void>;
  readonly release: () => void;
}

export interface SseDropProxy {
  readonly baseUrl: string;
  dropActiveSseAndGateNextReconnect(): SseDropGate;
  gateRequests(method: string, pathname: string): RequestPathGate;
  getReconnectStreamText(): string;
  close(): Promise<void>;
}

interface ActiveSseLink {
  readonly clientRes: ServerResponse;
  readonly upstreamReq: ClientRequest;
}

interface PendingReconnectGate {
  readonly resolveArrived: (info: ReconnectRequestInfo) => void;
  readonly releasePromise: Promise<undefined>;
}

interface ActivePathGate {
  readonly releasePromise: Promise<undefined>;
  readonly release: () => void;
}

interface ProxyState {
  readonly target: URL;
  readonly activeSse: Set<ActiveSseLink>;
  readonly reconnectChunks: string[];
  readonly activeCountByKey: Map<string, number>;
  readonly drainWaitersByKey: Map<string, Set<() => void>>;
  readonly pathGates: Map<string, ActivePathGate>;
  pendingGate: PendingReconnectGate | null;
}

function requestKey(method: string, pathname: string): string {
  return `${method.toUpperCase()} ${pathname}`;
}

function beginTrackedRequest(state: ProxyState, key: string): () => void {
  state.activeCountByKey.set(key, (state.activeCountByKey.get(key) ?? 0) + 1);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const next = (state.activeCountByKey.get(key) ?? 1) - 1;
    if (next <= 0) {
      state.activeCountByKey.delete(key);
      const waiters = state.drainWaitersByKey.get(key);
      if (waiters !== undefined) {
        state.drainWaitersByKey.delete(key);
        for (const notify of waiters) notify();
      }
      return;
    }
    state.activeCountByKey.set(key, next);
  };
}

function forwardHttpRequest(params: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly state: ProxyState;
  readonly isEvents: boolean;
  readonly recordReconnectChunks: boolean;
  readonly key: string;
}): void {
  const { req, res, state, isEvents, recordReconnectChunks, key } = params;
  const finishTracked = beginTrackedRequest(state, key);
  const headers = { ...req.headers, host: state.target.host };
  const upstreamReq = httpRequest(
    {
      hostname: state.target.hostname,
      port: state.target.port,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      if (recordReconnectChunks) {
        upstreamRes.on("data", (chunk: Buffer) => {
          state.reconnectChunks.push(chunk.toString("utf8"));
        });
      }
      upstreamRes.pipe(res);
    },
  );
  const link: ActiveSseLink = { clientRes: res, upstreamReq };
  if (isEvents) state.activeSse.add(link);
  const cleanup = (): void => { state.activeSse.delete(link); finishTracked(); };
  res.once("close", () => { cleanup(); upstreamReq.destroy(); });
  upstreamReq.once("error", (err) => { cleanup(); if (!res.destroyed) res.destroy(err); });
  req.pipe(upstreamReq);
}

function waitAndForward(params: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly state: ProxyState;
  readonly isEvents: boolean;
  readonly recordReconnectChunks: boolean;
  readonly key: string;
  readonly releasePromise: Promise<undefined>;
}): void {
  const { req, res, state, isEvents, recordReconnectChunks, key, releasePromise } = params;
  releasePromise
    .then(() => {
      if (req.destroyed || res.destroyed) return;
      forwardHttpRequest({ req, res, state, isEvents, recordReconnectChunks, key });
    })
    .catch((err: unknown) => {
      if (!res.destroyed) res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
}

function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: ProxyState,
): void {
  const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
  const key = requestKey(req.method ?? "GET", parsed.pathname);
  const isEvents = parsed.pathname === `${API_PREFIX}/events`;
  const sseGate = isEvents ? state.pendingGate : null;
  if (sseGate !== null) {
    state.pendingGate = null;
    const lastEventIdRaw = req.headers["last-event-id"];
    sseGate.resolveArrived({
      afterSeq: parsed.searchParams.get("afterSeq"),
      lastEventId: typeof lastEventIdRaw === "string" ? lastEventIdRaw : null,
    });
    waitAndForward({ req, res, state, isEvents, recordReconnectChunks: true, key, releasePromise: sseGate.releasePromise });
    return;
  }
  const pathGate = state.pathGates.get(key);
  if (pathGate !== undefined) {
    waitAndForward({ req, res, state, isEvents, recordReconnectChunks: false, key, releasePromise: pathGate.releasePromise });
    return;
  }
  forwardHttpRequest({ req, res, state, isEvents, recordReconnectChunks: false, key });
}

function destroyAllActiveSse(activeSse: Set<ActiveSseLink>): void {
  for (const link of [...activeSse]) {
    activeSse.delete(link);
    link.upstreamReq.destroy();
    link.clientRes.destroy();
  }
}

function createPathGate(state: ProxyState, method: string, pathname: string): RequestPathGate {
  const key = requestKey(method, pathname);
  if (state.pathGates.has(key)) throw new Error(`path gate already active for ${key}`);
  const gatePromise = Promise.withResolvers<undefined>();
  const activeGate: ActivePathGate = {
    releasePromise: gatePromise.promise,
    release: () => {
      if (state.pathGates.get(key) === activeGate) state.pathGates.delete(key);
      gatePromise.resolve(undefined);
    },
  };
  state.pathGates.set(key, activeGate);
  const drained = (state.activeCountByKey.get(key) ?? 0) === 0
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
      const waiters = state.drainWaitersByKey.get(key) ?? new Set<() => void>();
      waiters.add(resolve);
      state.drainWaitersByKey.set(key, waiters);
    });
  return { drained, release: activeGate.release };
}

export async function withQuestionsListGate<T>(
  proxy: SseDropProxy,
  run: (releaseGate: () => void) => Promise<T>,
): Promise<T> {
  const questionsGate = proxy.gateRequests("GET", `${API_PREFIX}/questions`);
  try {
    await questionsGate.drained;
    return await run(questionsGate.release);
  } finally {
    questionsGate.release();
  }
}

export async function startSseDropProxy(targetBaseUrl: string): Promise<SseDropProxy> {
  const state: ProxyState = {
    target: new URL(targetBaseUrl),
    activeSse: new Set(),
    reconnectChunks: [],
    activeCountByKey: new Map(),
    drainWaitersByKey: new Map(),
    pathGates: new Map(),
    pendingGate: null,
  };
  const server = createServer((req, res) => { handleProxyRequest(req, res, state); });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => { server.off("error", rejectListen); resolveListen(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("failed to bind SSE drop proxy");
  }
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    dropActiveSseAndGateNextReconnect(): SseDropGate {
      const arrived = Promise.withResolvers<ReconnectRequestInfo>();
      const release = Promise.withResolvers<undefined>();
      state.pendingGate = { resolveArrived: arrived.resolve, releasePromise: release.promise };
      destroyAllActiveSse(state.activeSse);
      return {
        nextRequestReady: arrived.promise,
        release: () => { release.resolve(undefined); },
      };
    },
    gateRequests: (method, pathname) => createPathGate(state, method, pathname),
    getReconnectStreamText: () => state.reconnectChunks.join(""),
    close: async () => {
      for (const gate of [...state.pathGates.values()]) gate.release();
      destroyAllActiveSse(state.activeSse);
      await new Promise<void>((resolveClose) => { server.close(() => { resolveClose(); }); });
    },
  };
}

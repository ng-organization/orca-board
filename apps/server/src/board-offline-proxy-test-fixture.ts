import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { API_PREFIX } from "@orca-board/contract";

// #574 proxy between the browser and the real backend. It stands for "the network to the backend":
// - `cutEvents()` cuts every open board event stream and keeps each new one waiting, unanswered
//   (like a laptop that went to sleep, or a phone whose Tailscale is off), until `restoreEvents()`;
// - `dropEvents()` cuts the open event streams once and lets the reconnect straight through;
// - `rejectCredential()` makes every later API call reach the backend with a credential the backend never
//   issued, so the real backend itself answers 401 (the board's credential is no longer accepted).
// Anything else (board shell, other API calls, conversation streams) is passed through untouched.

export interface OfflineProxy {
  readonly baseUrl: string;
  cutEvents(): void;
  restoreEvents(): void;
  dropEvents(): void;
  rejectCredential(): void;
  /** Event-stream requests that are being kept waiting right now. */
  heldEventRequests(): number;
  /** Event-stream requests the backend answered with 401. */
  unauthorizedEventReplies(): number;
  close(): Promise<void>;
}

interface Exchange {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
}

interface OpenStream {
  readonly res: ServerResponse;
  readonly upstream: ReturnType<typeof httpRequest>;
}

interface ProxyState {
  readonly target: URL;
  readonly bogusCredential: string;
  readonly open: Set<OpenStream>;
  readonly held: Set<Exchange>;
  holding: boolean;
  rejecting: boolean;
  unauthorizedEvents: number;
}

const EVENTS_PATH = `${API_PREFIX}/events`;

function isEventStream(req: IncomingMessage): boolean {
  return new URL(req.url ?? "/", "http://127.0.0.1").pathname === EVENTS_PATH;
}

function upstreamHeaders(req: IncomingMessage, state: ProxyState): IncomingMessage["headers"] {
  const headers = { ...req.headers, host: state.target.host };
  if (state.rejecting && headers.authorization !== undefined) {
    headers.authorization = `Bearer ${state.bogusCredential}`;
  }
  return headers;
}

function forward(exchange: Exchange, state: ProxyState): void {
  const { req, res } = exchange;
  const events = isEventStream(req);
  const upstream = httpRequest(
    { hostname: state.target.hostname, port: state.target.port, method: req.method ?? "GET", path: req.url ?? "/", headers: upstreamHeaders(req, state) },
    (upstreamRes) => {
      if (events && upstreamRes.statusCode === 401) state.unauthorizedEvents += 1;
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  const link: OpenStream = { res, upstream };
  if (events) state.open.add(link);
  res.once("close", () => {
    state.open.delete(link);
    upstream.destroy();
  });
  upstream.once("error", (err) => {
    state.open.delete(link);
    if (!res.destroyed) res.destroy(err);
  });
  req.pipe(upstream);
}

function handle(exchange: Exchange, state: ProxyState): void {
  if (!state.holding || !isEventStream(exchange.req)) {
    forward(exchange, state);
    return;
  }
  state.held.add(exchange);
  exchange.res.once("close", () => {
    state.held.delete(exchange);
  });
}

function destroyOpenStreams(state: ProxyState): void {
  for (const link of [...state.open]) {
    state.open.delete(link);
    link.upstream.destroy();
    link.res.destroy();
  }
}

function releaseHeld(state: ProxyState): void {
  const waiting = [...state.held];
  state.held.clear();
  for (const exchange of waiting) {
    if (!exchange.req.destroyed && !exchange.res.destroyed) forward(exchange, state);
  }
}

/** Starts the proxy on a free 127.0.0.1 port in front of `targetBaseUrl`. */
export async function startOfflineProxy(targetBaseUrl: string): Promise<OfflineProxy> {
  const state: ProxyState = {
    target: new URL(targetBaseUrl),
    bogusCredential: `orca_${randomBytes(32).toString("base64url")}`,
    open: new Set(),
    held: new Set(),
    holding: false,
    rejecting: false,
    unauthorizedEvents: 0,
  };
  const server = createServer((req, res) => {
    handle({ req, res }, state);
  });
  server.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("offline proxy did not bind a port");
  return {
    baseUrl: `http://127.0.0.1:${String(bound.port)}`,
    cutEvents: () => {
      state.holding = true;
      destroyOpenStreams(state);
    },
    restoreEvents: () => {
      state.holding = false;
      releaseHeld(state);
    },
    dropEvents: () => {
      destroyOpenStreams(state);
    },
    rejectCredential: () => {
      state.rejecting = true;
    },
    heldEventRequests: () => state.held.size,
    unauthorizedEventReplies: () => state.unauthorizedEvents,
    close: async () => {
      destroyOpenStreams(state);
      for (const exchange of state.held) exchange.res.destroy();
      state.held.clear();
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    },
  };
}

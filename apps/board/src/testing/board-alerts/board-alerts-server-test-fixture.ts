// #1084 验收测试共用：假后台。按 /api/... 路由回包（回包照 @orca-board/contract 的结构），并按先后记下每个请求的方法、路径和 JSON 请求体；
// 可以让某个路由的下一次请求先挂着，等测试放行再回包。
import { AgentIdSchema, parseJson } from "@orca-board/contract";
import { z } from "zod";
import { SERVER_MS, SERVER_TIME, VAPID_KEY_OLD } from "./board-alerts-data-test-fixture.ts";

export const API_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
export const CURRENT_DEVICE_ID = "dev:0194c0a1b2c30001";

interface RecordedRequest {
  readonly order: number;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface Deferred {
  readonly promise: Promise<void>;
  release(): void;
}

function createDeferred(): Deferred {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release: () => { release(); } };
}

interface DevicePushSeed {
  readonly subscribed: boolean;
  readonly lastPushStatus: "ok" | "expired" | "failed" | null;
  readonly lastPushDaysAgo: number | null;
  readonly lastSuccessDaysAgo: number | null;
  readonly consecutiveFailures: number;
  readonly needsReenableAlert: boolean;
  readonly staleReminderSuggested: boolean;
}

export interface DeviceSeed {
  readonly id: string;
  readonly name: string;
  readonly pairedDaysAgo: number;
  readonly lastUsedHoursAgo: number;
  readonly push: DevicePushSeed;
}

type TestPushReply =
  | { readonly kind: "result"; readonly status: "ok" | "expired" | "failed"; readonly httpStatus: number | null }
  | { readonly kind: "http_error"; readonly httpStatus: number; readonly code: string };

export interface AlertsFakeServer {
  readonly fetch: typeof globalThis.fetch;
  requestsTo(method: string, path: string): readonly RecordedRequest[];
  holdNext(method: string, path: string): Deferred;
  setVapidKey(key: string): void;
  setDevices(devices: readonly DeviceSeed[]): void;
  setTestPushReply(deviceId: string, reply: TestPushReply): void;
}

interface ServerState {
  vapidKey: string;
  devices: readonly DeviceSeed[];
  readonly testReplies: Map<string, TestPushReply>;
}

interface RouteContext {
  readonly state: ServerState;
  readonly body: unknown;
  readonly match: RegExpExecArray;
}

type RouteHandler = (ctx: RouteContext) => Response;

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
let requestOrder = 0;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function isoDaysAgo(days: number | null): string | null {
  return days === null ? null : new Date(SERVER_MS - days * MS_PER_DAY).toISOString();
}

function deviceJson(seed: DeviceSeed): unknown {
  const { push } = seed;
  return {
    id: seed.id, name: seed.name, pairedAt: isoDaysAgo(seed.pairedDaysAgo),
    lastUsedAt: new Date(SERVER_MS - seed.lastUsedHoursAgo * MS_PER_HOUR).toISOString(),
    push: {
      subscribed: push.subscribed, vapidPublicKeyMatches: push.subscribed, lastPushStatus: push.lastPushStatus,
      lastPushAt: isoDaysAgo(push.lastPushDaysAgo), lastSuccessAt: isoDaysAgo(push.lastSuccessDaysAgo),
      consecutiveFailures: push.consecutiveFailures, needsReenableAlert: push.needsReenableAlert,
      staleReminderSuggested: push.staleReminderSuggested,
    },
  };
}

function replyTestPush(state: ServerState, body: unknown): Response {
  const deviceId = z.object({ deviceId: z.string() }).safeParse(body).data?.deviceId ?? "";
  const reply = state.testReplies.get(deviceId) ?? { kind: "result", status: "ok", httpStatus: 201 };
  if (reply.kind === "http_error") {
    return json({ defined: true, status: reply.httpStatus, code: reply.code, message: reply.code, data: { params: { deviceId } } }, reply.httpStatus);
  }
  const reason = reply.status === "ok" ? null : "push service rejected";
  return json({ deviceId, status: reply.status, httpStatus: reply.httpStatus, attemptedAt: SERVER_TIME, reason });
}

function emptyConversation(rawAgentId: string | undefined): Response {
  return json({
    agentId: AgentIdSchema.parse(rawAgentId), serverTime: SERVER_TIME, conversationSeq: 0, hasPreviousSessions: false,
    mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
  });
}

const ROUTES: readonly { readonly method: string; readonly path: RegExp; readonly handle: RouteHandler }[] = [
  { method: "GET", path: /^\/api\/questions$/u, handle: () => json({ serverTime: SERVER_TIME, totalCount: 0, questions: [], groups: [] }) },
  {
    method: "GET", path: /^\/api\/alerts\/push\/config$/u,
    handle: ({ state }) => json({ vapidPublicKey: state.vapidKey, subject: "https://github.com/ng-technology-llc/orca-board", allowedEndpointHosts: ["web.push.apple.com"] }),
  },
  {
    method: "POST", path: /^\/api\/alerts\/push\/subscribe$/u,
    handle: ({ state }) => json({ deviceId: CURRENT_DEVICE_ID, subscribedAt: SERVER_TIME, vapidPublicKey: state.vapidKey }),
  },
  { method: "POST", path: /^\/api\/alerts\/presence$/u, handle: () => json({ serverTime: SERVER_TIME, pushSuppressed: true, suppressUntil: null }) },
  { method: "POST", path: /^\/api\/alerts\/push\/test$/u, handle: ({ state, body }) => replyTestPush(state, body) },
  {
    method: "GET", path: /^\/api\/devices$/u,
    handle: ({ state }) => json({ serverTime: SERVER_TIME, currentDeviceId: CURRENT_DEVICE_ID, devices: state.devices.map(deviceJson) }),
  },
  { method: "GET", path: /^\/api\/agents\/([^/]+)\/conversation$/u, handle: ({ match }) => emptyConversation(match[1]) },
  {
    method: "POST", path: /^\/api\/agents\/([^/]+)\/read$/u,
    handle: ({ match }) => json({ agentId: AgentIdSchema.parse(match[1]), readUpToTurn: 2, status: "idle", changed: true }),
  },
];

async function readJsonBody(req: Request): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const text = await req.clone().text();
  return text.length === 0 ? null : parseJson(text, z.unknown());
}

function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

export function createAlertsFakeServer(): AlertsFakeServer {
  const requests: RecordedRequest[] = [];
  const holds = new Map<string, Deferred[]>();
  const state: ServerState = { vapidKey: VAPID_KEY_OLD, devices: [], testReplies: new Map() };

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    const body = await readJsonBody(req);
    requestOrder += 1;
    requests.push({ order: requestOrder, method: req.method, path, body });
    await holds.get(routeKey(req.method, path))?.shift()?.promise;
    for (const route of ROUTES) {
      const match = route.method === req.method ? route.path.exec(path) : null;
      if (match !== null) return route.handle({ state, body, match });
    }
    return new Response("Not Found", { status: 404 });
  };

  return {
    fetch: fetchImpl,
    requestsTo: (method, path) => requests.filter((r) => r.method === method && r.path === path),
    holdNext: (method, path) => {
      const deferred = createDeferred();
      const key = routeKey(method, path);
      holds.set(key, [...(holds.get(key) ?? []), deferred]);
      return deferred;
    },
    setVapidKey: (key) => { state.vapidKey = key; },
    setDevices: (next) => { state.devices = next; },
    setTestPushReply: (deviceId, reply) => { state.testReplies.set(deviceId, reply); },
  };
}

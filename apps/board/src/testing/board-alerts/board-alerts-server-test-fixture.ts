// 提醒测试共用：假后台。按 /api/... 路由回包（回包照 @orca-board/contract 的结构），并按先后记下每个请求的方法、路径、JSON 请求体和带没带 keepalive；
// 可以让某个路由的下一次请求先挂着，等测试放行再回包。
import { AgentIdSchema, type PendingQuestion, parseJson } from "@orca-board/contract";
import { z } from "zod";
import { SERVER_MS, SERVER_TIME, VAPID_KEY_OLD } from "./board-alerts-data-test-fixture.ts";

export const API_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
export const CURRENT_DEVICE_ID = "dev:0194c0a1b2c30001";

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  /** 页面被冻住、关掉以后浏览器还会把这个请求发完。 */
  readonly keepalive: boolean;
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
  setDevices(devices: readonly DeviceSeed[]): void;
  setQuestions(questions: readonly PendingQuestion[]): void;
  setConversationReply(agentId: string, text: string): void;
  setTestPushReply(deviceId: string, reply: TestPushReply): void;
}

interface ServerState {
  devices: readonly DeviceSeed[];
  questions: readonly PendingQuestion[];
  uploadedImages: number;
  readonly repliesByAgent: Map<string, string>;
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

function replyConversation(state: ServerState, rawAgentId: string | undefined): Response {
  const agentId = AgentIdSchema.parse(rawAgentId);
  const replyText = state.repliesByAgent.get(agentId);
  if (replyText === undefined) {
    return json({
      agentId, serverTime: SERVER_TIME, conversationSeq: 0, hasPreviousSessions: false,
      mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
    });
  }
  return json({
    agentId, serverTime: SERVER_TIME, conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: "sess-cur", isCurrentSession: true,
    blocks: [{
      id: "b-reply", sessionId: "sess-cur", timestamp: SERVER_TIME,
      kind: "assistant_reply", text: replyText, isError: false, truncated: false, outputId: null,
    }],
    olderCursor: null, hasMoreOlder: false,
  });
}

function replyQuestions(state: ServerState): Response {
  return json({
    serverTime: SERVER_TIME,
    totalCount: state.questions.length,
    questions: state.questions,
    groups: [],
  });
}

// 公钥接口一直回旧的那把：换钥测试靠它分出用的是换钥事件里的新公钥，还是又去问了接口。
const ROUTES: readonly { readonly method: string; readonly path: RegExp; readonly handle: RouteHandler }[] = [
  {
    method: "POST", path: /^\/api\/pairing\/exchange$/u,
    handle: () => json({
      token: "tok-repaired-owner", tokenType: "Bearer", identity: { kind: "owner" },
      device: { id: CURRENT_DEVICE_ID, name: "Mobile Safari", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
      expiresAt: null,
    }),
  },
  { method: "GET", path: /^\/api\/board\/settings$/u, handle: () => json({ serverTime: SERVER_TIME, defaultLocale: null }) },
  { method: "GET", path: /^\/api\/questions$/u, handle: ({ state }) => replyQuestions(state) },
  {
    method: "POST", path: /^\/api\/questions\/([^/]+)\/answer$/u,
    handle: ({ state, match }) => {
      const questionId = match[1] ?? "";
      state.questions = state.questions.filter((q) => q.id !== questionId);
      return json({ questionId, serverTime: SERVER_TIME, answer: { kind: "ask_user", answers: [], answeredAt: SERVER_TIME } });
    },
  },
  {
    method: "GET", path: /^\/api\/alerts\/push\/config$/u,
    handle: () => json({ vapidPublicKey: VAPID_KEY_OLD, subject: "https://github.com/ng-technology-llc/orca-board", allowedEndpointHosts: ["web.push.apple.com"] }),
  },
  {
    method: "POST", path: /^\/api\/alerts\/push\/subscribe$/u,
    handle: () => json({ deviceId: CURRENT_DEVICE_ID, subscribedAt: SERVER_TIME, vapidPublicKey: VAPID_KEY_OLD }),
  },
  { method: "POST", path: /^\/api\/alerts\/presence$/u, handle: () => json({ serverTime: SERVER_TIME, pushSuppressed: true, suppressUntil: null }) },
  { method: "POST", path: /^\/api\/alerts\/opened$/u, handle: () => json({ ok: true, recorded: true, serverTime: SERVER_TIME }) },
  { method: "POST", path: /^\/api\/alerts\/push\/test$/u, handle: ({ state, body }) => replyTestPush(state, body) },
  {
    method: "GET", path: /^\/api\/devices$/u,
    handle: ({ state }) => json({ serverTime: SERVER_TIME, currentDeviceId: CURRENT_DEVICE_ID, devices: state.devices.map(deviceJson) }),
  },
  { method: "GET", path: /^\/api\/agents\/([^/]+)\/conversation$/u, handle: ({ state, match }) => replyConversation(state, match[1]) },
  {
    method: "POST", path: /^\/api\/agents\/([^/]+)\/read$/u,
    handle: ({ match }) => json({ agentId: AgentIdSchema.parse(match[1]), readUpToTurn: 2, status: "idle", changed: true }),
  },
  {
    method: "POST", path: /^\/api\/agents\/([^/]+)\/images$/u,
    handle: ({ state, match }) => {
      const imageId = `img:${(0x1122334455667788n + BigInt(state.uploadedImages)).toString(16).padStart(16, "0")}`;
      state.uploadedImages += 1;
      return json({ imageId, agentId: AgentIdSchema.parse(match[1]), mimeType: "image/png", sizeBytes: 4, expiresAt: SERVER_TIME });
    },
  },
  {
    method: "POST", path: /^\/api\/agents\/([^/]+)\/messages$/u,
    handle: ({ match }) => json({ messageId: "msg:001122334455", agentId: AgentIdSchema.parse(match[1]), deliveryState: "delivered", sentAt: SERVER_TIME, imageCount: 0 }),
  },
];

async function readJsonBody(req: Request): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.length > 0 && !contentType.includes("application/json")) return null;
  const text = await req.clone().text();
  return text.length === 0 ? null : parseJson(text, z.unknown());
}

function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

export function createAlertsFakeServer(): AlertsFakeServer {
  const requests: RecordedRequest[] = [];
  const holds = new Map<string, Deferred[]>();
  const state: ServerState = { devices: [], questions: [], uploadedImages: 0, repliesByAgent: new Map(), testReplies: new Map() };

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    const body = await readJsonBody(req);
    requests.push({ method: req.method, path, body, keepalive: init?.keepalive === true });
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
    setDevices: (next) => { state.devices = next; },
    setQuestions: (next) => { state.questions = next; },
    setConversationReply: (agentId, text) => { state.repliesByAgent.set(agentId, text); },
    setTestPushReply: (deviceId, reply) => { state.testReplies.set(deviceId, reply); },
  };
}

const ALERT_OPEN_ROUTES = new Set(["url", "message", "pickup"]);

export interface ParsedOpenedReport {
  readonly agentId: string | null;
  readonly route: string | null;
  readonly swVersion: string | null;
  readonly hasNonEmptySwVersion: boolean;
  readonly hasTitleOrBody: boolean;
  readonly rawText: string;
}

export function readOpenedAlertReports(server: AlertsFakeServer): readonly ParsedOpenedReport[] {
  return server.requestsTo("POST", "/api/alerts/opened").map((req) => {
    const obj = z.record(z.string(), z.unknown()).parse(req.body);
    const agentId = typeof obj["agentId"] === "string" ? obj["agentId"] : null;
    let route: string | null = null;
    let swVersion: string | null = null;
    for (const [key, val] of Object.entries(obj)) {
      if (key === "agentId") continue;
      if (typeof val === "string" && ALERT_OPEN_ROUTES.has(val)) route = val;
      else if (key !== "title" && key !== "body" && typeof val === "string") swVersion = val;
    }
    return {
      agentId,
      route,
      swVersion,
      hasNonEmptySwVersion: swVersion !== null && swVersion.trim().length > 0,
      hasTitleOrBody: Object.hasOwn(obj, "title") || Object.hasOwn(obj, "body"),
      rawText: JSON.stringify(obj),
    };
  });
}

export function readPresenceSwVersions(server: AlertsFakeServer): readonly (string | null)[] {
  return server.requestsTo("POST", "/api/alerts/presence").map((req) => {
    const obj = z.record(z.string(), z.unknown()).parse(req.body);
    for (const [key, val] of Object.entries(obj)) {
      if (key === "visible" || key === "interactedAt") continue;
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
    return null;
  });
}

export function readLatestPresenceSwVersion(server: AlertsFakeServer): string | null {
  for (const version of [...readPresenceSwVersions(server)].reverse()) {
    if (version !== null) return version;
  }
  return null;
}

// 点提醒落到哪里（验收夹具）：后台真发出的推送载荷，交给看板打包后的 service-worker.js（发布时给手机的就是这一份）去弹提醒、处理点按。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext, runInNewContext } from "node:vm";
import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, SubscribePushOutputSchema, parseJson,
  type AgentProvider, type ProjectSummary,
} from "@orca-board/contract";
import type { Page } from "playwright-core";
import { vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, mintBoardPairingCode, resolvePrebuiltBoardDist, withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { registerSeg5Question } from "../board-seg5-test-fixture.ts";
import { deviceApi } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { REPO_PROJECT_ID, SceneCore, terminal } from "../service/board-activity-1124-test-fixture.ts";
import { createPushInbox, createSubscription, openPush, subscribeBody, type FakeSubscription, type PushInbox } from "./alerts-push-inbox-test-fixture.ts";
import { IPHONE } from "./board-wide-layout-scrollbar-test-fixture.ts";

const NavigateMessageSchema = z.looseObject({ agentId: z.string(), focus: z.string(), questionId: z.string().nullable(), url: z.string() });
interface TapOutcome { readonly shown: number; readonly opened: readonly string[]; readonly focused: number; readonly messages: readonly z.infer<typeof NavigateMessageSchema>[] }
export interface ShownPackedNotification { readonly navigate: string | undefined; readonly data: unknown }
export interface PackedCacheDumpEntry { readonly bucket: string; readonly url: string; readonly text: string; readonly headers: Readonly<Record<string, string>> }
type VmCacheInput = string | URL | Request;

export interface VmCacheLike {
  match(req: VmCacheInput): Promise<Response | undefined>; matchAll(req?: VmCacheInput): Promise<readonly Response[]>;
  add(req: VmCacheInput): Promise<void>; addAll(reqs: Iterable<VmCacheInput>): Promise<void>;
  put(req: VmCacheInput, res: Response): Promise<void>; delete(req: VmCacheInput): Promise<boolean>; keys(req?: VmCacheInput): Promise<readonly Request[]>;
}
export interface VmCacheStorageLike {
  match(req: VmCacheInput, opts?: { readonly cacheName?: string }): Promise<Response | undefined>;
  has(name: string): Promise<boolean>; open(name: string): Promise<VmCacheLike>; delete(name: string): Promise<boolean>; keys(): Promise<string[]>;
}
export interface PackedServiceWorker {
  readonly caches: VmCacheStorageLike;
  readonly deliverAndTap: (payloadText: string, boardOpen: boolean) => Promise<TapOutcome>;
  readonly deliverPushOnly: (payloadText: string) => Promise<ShownPackedNotification>;
  readonly tapLastShown: (boardOpen: boolean) => Promise<TapOutcome>;
  readonly receiveClientMessage: (data: unknown) => Promise<void>;
  readonly dumpCaches: () => Promise<readonly PackedCacheDumpEntry[]>;
}

const cacheKey = (req: VmCacheInput, origin: string): string => new URL(typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url, origin).toString();

function createVmCache(origin: string): VmCacheLike {
  const entries = new Map<string, Response>();
  const put = (req: VmCacheInput, res: Response): Promise<void> => { entries.set(cacheKey(req, origin), res.clone()); return Promise.resolve(); };
  return {
    match: (req) => Promise.resolve(entries.get(cacheKey(req, origin))?.clone()),
    matchAll: (req) => Promise.resolve(req !== undefined ? [entries.get(cacheKey(req, origin))].filter((r): r is Response => r !== undefined).map((r) => r.clone()) : [...entries.values()].map((r) => r.clone())),
    add: async (req) => { await put(req, new Response("ok")); },
    addAll: async (reqs) => { for (const r of reqs) await put(r, new Response("ok")); },
    put, delete: (req) => Promise.resolve(entries.delete(cacheKey(req, origin))),
    keys: (req) => Promise.resolve(req !== undefined ? (entries.has(cacheKey(req, origin)) ? [new Request(cacheKey(req, origin))] : []) : [...entries.keys()].map((u) => new Request(u))),
  };
}

export function createVmCacheStorage(origin: string): VmCacheStorageLike {
  const buckets = new Map<string, VmCacheLike>();
  return {
    match: async (req, opts) => {
      if (opts?.cacheName !== undefined) return buckets.get(opts.cacheName)?.match(req);
      for (const b of buckets.values()) { const hit = await b.match(req); if (hit !== undefined) return hit; }
      return undefined;
    },
    has: (name) => Promise.resolve(buckets.has(name)),
    open: (name) => { const cur = buckets.get(name) ?? createVmCache(origin); buckets.set(name, cur); return Promise.resolve(cur); },
    delete: (name) => Promise.resolve(buckets.delete(name)),
    keys: () => Promise.resolve([...buckets.keys()]),
  };
}

async function dumpVmCaches(caches: VmCacheStorageLike): Promise<readonly PackedCacheDumpEntry[]> {
  const out: PackedCacheDumpEntry[] = [];
  for (const bucket of await caches.keys()) {
    const cache = await caches.open(bucket);
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      const headers: Record<string, string> = {};
      res?.headers.forEach((val: string, key: string) => { headers[key] = val; });
      out.push({ bucket, url: req.url, text: res !== undefined ? await res.text() : "", headers });
    }
  }
  return out;
}

function webGlobals(): Record<string, unknown> {
  const builtIn = new Set(z.array(z.string()).parse(runInNewContext("Object.getOwnPropertyNames(globalThis)")));
  const nodeOnly = new Set(["global", "process", "Buffer"]);
  const names = Object.getOwnPropertyNames(globalThis).filter((name) => !builtIn.has(name) && !nodeOnly.has(name));
  return { ...Object.fromEntries(names.map((name): [string, unknown] => [name, Reflect.get(globalThis, name)])), Error, TypeError };
}

export function bootPackedServiceWorker(distDir: string, origin: string, caches: VmCacheStorageLike = createVmCacheStorage(origin)): PackedServiceWorker {
  const bus = new EventTarget();
  const shown: ShownPackedNotification[] = [];
  const opened: string[] = [];
  const messages: unknown[] = [];
  let focused = 0;
  let hasOpenBoard = false;
  const openBoard = {
    id: "window-client-1", type: "window", url: `${origin}/`,
    focus: () => { focused += 1; return Promise.resolve(); },
    postMessage: (message: unknown) => { messages.push(message); },
  };
  const registration = {
    showNotification: (...args: readonly [string, object]) => {
      const rawNav: unknown = Reflect.get(args[1], "navigate");
      shown.push({ navigate: typeof rawNav === "string" ? rawNav : undefined, data: Reflect.get(args[1], "data") });
      return Promise.resolve();
    },
  };
  const clients = {
    claim: () => Promise.resolve(), matchAll: () => Promise.resolve(hasOpenBoard ? [openBoard] : []),
    openWindow: (url: string) => { opened.push(url); return Promise.resolve(null); },
  };
  const context = createContext({
    ...webGlobals(), ServiceWorkerGlobalScope: Object, location: { origin, pathname: "/service-worker.js" },
    navigator: {}, caches, registration, clients, skipWaiting: () => Promise.resolve(), addEventListener: bus.addEventListener.bind(bus),
  });
  runInContext(readFileSync(join(distDir, "service-worker.js"), "utf8"), context);
  const fire = async (type: "push" | "notificationclick" | "message", detail: object, requireWaitUntil = true): Promise<void> => {
    const pending: Promise<unknown>[] = [];
    bus.dispatchEvent(Object.assign(new Event(type), detail, { waitUntil: (task: Promise<unknown>) => { pending.push(task); } }));
    if (requireWaitUntil && pending.length === 0) throw new Error(`the packed service worker did not handle "${type}"`);
    await Promise.all(pending);
  };
  const tapLastShown = async (boardOpen: boolean): Promise<TapOutcome> => {
    hasOpenBoard = boardOpen; focused = 0; opened.length = 0; messages.length = 0;
    await fire("notificationclick", { notification: { data: shown.at(-1)?.data, close: () => undefined } });
    return { shown: shown.length, opened: [...opened], focused, messages: z.array(NavigateMessageSchema).parse(messages) };
  };
  return {
    caches, tapLastShown, dumpCaches: () => dumpVmCaches(caches),
    deliverAndTap: async (payloadText, boardOpen) => { shown.length = 0; await fire("push", { data: { text: () => payloadText } }); return tapLastShown(boardOpen); },
    deliverPushOnly: async (payloadText) => { shown.length = 0; await fire("push", { data: { text: () => payloadText } }); return shown.at(-1) ?? { navigate: undefined, data: undefined }; },
    receiveClientMessage: (data) => fire("message", { data, ports: [], source: openBoard }, false),
  };
}

export interface PhoneAi {
  readonly address: string; readonly id: string; readonly name: string;
  readonly provider?: "claude_code" | "codex" | "agy";
  readonly conversation: readonly Readonly<Record<string, unknown>>[];
}

const FAST_RULES = { holdMs: { waiting: 40, new_reply: 25, error: 25 }, mergeWindowMs: 50, workingResetMs: 1 } as const;
const FIRST_PID = 61_001;
const appNameOf = (p: AgentProvider): string => (p === "codex" ? "codex" : p === "agy" ? "agy" : "claude-code");
const cmdNameOf = (p: AgentProvider): string => (p === "codex" ? "codex" : p === "agy" ? "agy" : "claude");

function resolverFor(projectName: string): ProjectResolverPort {
  return {
    resolveProject: (): Promise<ProjectSummary> => Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: projectName }),
    lookupRemoteRepo: () => Promise.resolve("github.com/acme/social-factory"),
    clearCache: () => undefined,
  };
}

function writeConversations(root: string, ais: readonly PhoneAi[]): SessionLocatorPort {
  const files = new Map<number, { readonly provider: "claude_code" | "agy"; readonly sessionId: ReturnType<typeof ConversationSessionIdSchema.parse>; readonly filePath: string }>();
  ais.forEach((ai, index) => {
    const provider = ai.provider ?? "claude_code";
    if (provider === "codex") return;
    const filePath = join(root, `sess-${ai.address}.jsonl`);
    writeFileSync(filePath, `${ai.conversation.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
    files.set(FIRST_PID + index, { provider, sessionId: ConversationSessionIdSchema.parse(`sess-${ai.address}`), filePath });
  });
  return {
    locate: (target) => {
      const found = target.rootPid === null ? undefined : files.get(target.rootPid);
      return Promise.resolve(found === undefined ? { kind: "empty" } : { kind: "located", session: { ...found, fullFilePath: null, fileExists: true } });
    },
  };
}

const ServerLogLineSchema = z.object({ ts: z.string(), event: z.string(), fields: z.record(z.string(), z.unknown()).optional() });
type ServerLogLine = z.infer<typeof ServerLogLineSchema>;

export interface AlertPhone {
  readonly page: Page; readonly origin: string; readonly logDir: string; readonly swWorker: PackedServiceWorker;
  readonly ask: (ai: PhoneAi, kind: "question" | "permission", question: unknown) => Promise<{ readonly questionId: string; readonly payloadText: string }>;
  readonly deliverAndTap: PackedServiceWorker["deliverAndTap"];
  readonly openPage: (url: string) => Promise<Page>;
  readonly readServerLogs: () => readonly ServerLogLine[];
}

async function signIn(page: Page, server: RunningServer): Promise<string> {
  const authorized = page.waitForRequest((request) => request.headers()["authorization"]?.startsWith("Bearer ") === true);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  const header = (await authorized).headers()["authorization"] ?? "";
  await page.getByTestId("project-list").filter({ visible: true }).waitFor({ state: "visible" });
  return header.slice("Bearer ".length);
}

async function subscribePhone(server: RunningServer, token: string): Promise<FakeSubscription> {
  const sub = createSubscription("web.push.apple.com", "phone");
  const res = await deviceApi(server, "POST", "/alerts/push/subscribe", { token, body: subscribeBody(sub, "mobile") });
  if (res.status !== 200) throw new Error(`subscribing the phone failed (${String(res.status)}): ${res.text}`);
  parseJson(res.text, SubscribePushOutputSchema);
  return sub;
}

function createAsk(server: RunningServer, core: SceneCore, inbox: PushInbox, sub: FakeSubscription): AlertPhone["ask"] {
  return async (ai, kind, question) => {
    const agentId = AgentIdSchema.parse(ai.id);
    const hook = server.authService.issueCredential({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300, { origin: "restricted_hook", boundAgentId: agentId });
    const questionId = await registerSeg5Question(server, hook.token, question);
    const before = inbox.to(sub.endpoint).length;
    await core.setStatus(ai.address, { state: "blocked", app: appNameOf(ai.provider ?? "claude_code"), kind, msg: "Waiting for the owner" }, Date.now());
    const push = await vi.waitFor(() => {
      const received = inbox.to(sub.endpoint)[before];
      if (received === undefined) throw new Error("the backend has not pushed this alert to the phone yet");
      return received;
    }, { timeout: 5_000, interval: 25 });
    return { questionId, payloadText: openPush(push, sub).plaintext };
  };
}

function readLogsIn(logDir: string): readonly ServerLogLine[] {
  return ["operation.jsonl", "diagnostic.jsonl"].map((f) => join(logDir, f)).filter((f) => existsSync(f))
    .flatMap((f) => readFileSync(f, "utf8").split("\n")).map((l) => l.trim()).filter((l) => l.length > 0)
    .map((l) => parseJson(l, ServerLogLineSchema));
}

const STANDALONE_SW_BRIDGE_INIT_SCRIPT = [
  "Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => true });",
  "if (typeof ServiceWorker !== 'undefined') {",
  "  const origPost = ServiceWorker.prototype.postMessage;",
  "  ServiceWorker.prototype.postMessage = function (data) {",
  "    if (typeof window.__orcaForwardSwPostMessage === 'function') window.__orcaForwardSwPostMessage(JSON.stringify(data));",
  "    return origPost.apply(this, arguments);",
  "  };",
  "}",
].join("\n");

export async function withAlertPhone(
  projectName: string, ais: readonly PhoneAi[], run: (phone: AlertPhone) => Promise<void>, options: { readonly standalone?: boolean } = {},
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "orca-alert-click-"));
  const inbox = createPushInbox();
  const core = new SceneCore(ais.map((ai, index) => {
    const pid = FIRST_PID + index; const cwd = `/work/social-factory-${ai.address}`; const provider = ai.provider ?? "claude_code"; const cmd = cmdNameOf(provider);
    return terminal(ai.address, { name: ai.name, cwd, pid, foreground: { pid, name: cmd, argv: [cmd], cwd }, status: { state: "working", app: appNameOf(provider), msg: "Reading files" } satisfies HerdrStatus, status_ms: Date.now() - 60_000 });
  }));
  let server: RunningServer | null = null;
  try {
    const env = { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: join(root, "no-tailscale"), XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") };
    const dist = await resolvePrebuiltBoardDist();
    const running = await bootWithDistCleanup(dist, (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, configOptions: { env, homeDir: join(root, "home") }, herdrClient: core.client, herdrDispatch: core.base.dispatch,
      projectResolver: resolverFor(projectName), sessionLocator: writeConversations(root, ais),
      alerts: { pushFetch: inbox.fetch, rules: FAST_RULES, presence: { activeWindowMs: 1 }, privacy: { scanLines: () => Promise.resolve({ kind: "clean" }) } },
    })));
    server = running;
    const swWorker = bootPackedServiceWorker(dist.distDir, running.baseUrl);
    await withBoardBrowserContext(IPHONE.context, async (context) => {
      context.setDefaultTimeout(8_000);
      if (options.standalone === true) {
        await context.exposeFunction("__orcaForwardSwPostMessage", (rawJson: string) => swWorker.receiveClientMessage(parseJson(rawJson, z.unknown())));
        await context.addInitScript(STANDALONE_SW_BRIDGE_INIT_SCRIPT);
      }
      const page = await context.newPage();
      const sub = await subscribePhone(running, await signIn(page, running));
      await run({
        page, origin: running.baseUrl, logDir: running.config.paths.logDir, swWorker,
        ask: createAsk(running, core, inbox, sub), deliverAndTap: swWorker.deliverAndTap,
        openPage: async (url) => { const opened = await context.newPage(); await opened.goto(url); return opened; },
        readServerLogs: () => readLogsIn(running.config.paths.logDir),
      });
    });
  } finally {
    await server?.stop(); rmSync(root, { recursive: true, force: true });
  }
}

export async function postToOpenBoard(page: Page, messages: TapOutcome["messages"]): Promise<void> {
  for (const message of messages) await page.evaluate(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(message)} }))`);
}

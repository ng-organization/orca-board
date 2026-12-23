// 点提醒落到哪里（验收夹具）：后台真发出的推送载荷，交给看板打包后的 service-worker.js（发布时给手机的就是这一份）去弹提醒、处理点按。
// - `bootPackedServiceWorker`：在 Node 的 vm 里跑这份 service-worker.js，毫秒级；只有弹提醒、窗口列表、开网页这几个系统接口是假的，记下收到了什么。
// - `withAlertPhone`：真后台（startServer，提醒稳住 / 合并窗用毫秒级）+ 真浏览器里的真看板页面，iPhone 竖屏 390×844 触屏。
//   手机用自己的登录凭证登记推送订阅；后台把推送加密发到假推送服务，夹具用订阅方的密钥解开，得到手机真会收到的载荷原文。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext, runInNewContext } from "node:vm";
import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, SubscribePushOutputSchema, parseJson, type ProjectSummary,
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
import { IPHONE, type ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";

const NavigateMessageSchema = z.looseObject({ agentId: z.string(), focus: z.string(), questionId: z.string().nullable(), url: z.string() });

/** 点了提醒以后：弹过几条、让系统打开的网址、把开着的看板拉到最前面几次、发给开着的看板的站内跳转消息。 */
interface TapOutcome {
  readonly shown: number;
  readonly opened: readonly string[];
  readonly focused: number;
  readonly messages: readonly z.infer<typeof NavigateMessageSchema>[];
}

export interface PackedServiceWorker {
  /** 收到一条推送（`payloadText` 是载荷原文）并点一下弹出来的提醒；`boardOpen`：这时手机上有没有开着的看板。 */
  readonly deliverAndTap: (payloadText: string, boardOpen: boolean) => Promise<TapOutcome>;
}

/** 空的 vm 里没有、浏览器和 Node 都有的网页全局（URL、Request、TransformStream…）；TypeError 也换成同一份，两边抛的错才互相认得。 */
function webGlobals(): Record<string, unknown> {
  const builtIn = new Set(z.array(z.string()).parse(runInNewContext("Object.getOwnPropertyNames(globalThis)")));
  const nodeOnly = new Set(["global", "process", "Buffer"]);
  const names = Object.getOwnPropertyNames(globalThis).filter((name) => !builtIn.has(name) && !nodeOnly.has(name));
  return { ...Object.fromEntries(names.map((name): [string, unknown] => [name, Reflect.get(globalThis, name)])), Error, TypeError };
}

/** 跑起 `distDir` 里打包好的 service-worker.js，看板地址是 `origin`。 */
export function bootPackedServiceWorker(distDir: string, origin: string): PackedServiceWorker {
  const bus = new EventTarget();
  const shown: unknown[] = [];
  const opened: string[] = [];
  const messages: unknown[] = [];
  let focused = 0;
  let hasOpenBoard = false;
  const openBoard = {
    url: `${origin}/`,
    focus: () => { focused += 1; return Promise.resolve(); },
    postMessage: (message: unknown) => { messages.push(message); },
  };
  const context = createContext({
    ...webGlobals(), ServiceWorkerGlobalScope: Object, location: { origin, pathname: "/service-worker.js" }, navigator: {}, caches: {},
    registration: { showNotification: (...args: readonly [string, { readonly data?: unknown }]) => { shown.push(args[1].data); return Promise.resolve(); } },
    clients: {
      claim: () => Promise.resolve(), matchAll: () => Promise.resolve(hasOpenBoard ? [openBoard] : []),
      openWindow: (url: string) => { opened.push(url); return Promise.resolve(null); },
    },
    skipWaiting: () => Promise.resolve(), addEventListener: bus.addEventListener.bind(bus),
  });
  runInContext(readFileSync(join(distDir, "service-worker.js"), "utf8"), context);
  const fire = async (type: "push" | "notificationclick", detail: object): Promise<void> => {
    const pending: Promise<unknown>[] = [];
    bus.dispatchEvent(Object.assign(new Event(type), detail, { waitUntil: (task: Promise<unknown>) => { pending.push(task); } }));
    if (pending.length === 0) throw new Error(`the packed service worker did not handle "${type}"`);
    await Promise.all(pending);
  };
  return {
    deliverAndTap: async (payloadText, boardOpen) => {
      hasOpenBoard = boardOpen;
      focused = 0;
      for (const list of [shown, opened, messages]) list.length = 0;
      await fire("push", { data: { text: () => payloadText } });
      await fire("notificationclick", { notification: { data: shown[0], close: () => undefined } });
      return { shown: shown.length, opened: [...opened], focused, messages: z.array(NavigateMessageSchema).parse(messages) };
    },
  };
}

export interface PhoneAi {
  readonly address: string;
  readonly id: string;
  readonly name: string;
  readonly conversation: readonly ClaudeRecord[];
}

const FAST_RULES = { holdMs: { waiting: 40, new_reply: 25, error: 25 }, mergeWindowMs: 50, workingResetMs: 1 } as const;
const WORKING: HerdrStatus = { state: "working", app: "claude-code", msg: "Reading files" };
const FIRST_PID = 61_001;

function resolverFor(projectName: string): ProjectResolverPort {
  return {
    resolveProject: (): Promise<ProjectSummary> => Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: projectName }),
    lookupRemoteRepo: () => Promise.resolve("github.com/acme/social-factory"),
    clearCache: () => undefined,
  };
}

function writeConversations(root: string, ais: readonly PhoneAi[]): SessionLocatorPort {
  const files = new Map(ais.map((ai, index) => {
    const filePath = join(root, `sess-${ai.address}.jsonl`);
    writeFileSync(filePath, `${ai.conversation.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
    return [FIRST_PID + index, { sessionId: ConversationSessionIdSchema.parse(`sess-${ai.address}`), filePath }] as const;
  }));
  return {
    locate: (target) => {
      const found = target.rootPid === null ? undefined : files.get(target.rootPid);
      return Promise.resolve(found === undefined
        ? { kind: "empty" }
        : { kind: "located", session: { provider: "claude_code", ...found, fullFilePath: null, fileExists: true } });
    },
  };
}

export interface AlertPhone {
  /** 手机上现在开着的看板（已登录，停在首页）。 */
  readonly page: Page;
  readonly origin: string;
  /** 这个 AI 用钩子问交办人（`question` 是登记问题的请求体），状态变成等你；返回问题号和后台推到这台手机的提醒载荷原文。 */
  readonly ask: (ai: PhoneAi, kind: "question" | "permission", question: unknown) => Promise<{ readonly questionId: string; readonly payloadText: string }>;
  readonly deliverAndTap: PackedServiceWorker["deliverAndTap"];
  /** 同一台手机（同一份登录）上新开一个网页。 */
  readonly openPage: (url: string) => Promise<Page>;
}

/** 打开看板登录，返回这台手机拿到的登录凭证。 */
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
    const hook = server.authService.issueCredential(
      { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300, { origin: "restricted_hook", boundAgentId: agentId },
    );
    const questionId = await registerSeg5Question(server, hook.token, question);
    const before = inbox.to(sub.endpoint).length;
    await core.setStatus(ai.address, { state: "blocked", app: "claude-code", kind, msg: "Waiting for the owner" }, Date.now());
    const push = await vi.waitFor(() => {
      const received = inbox.to(sub.endpoint)[before];
      if (received === undefined) throw new Error("the backend has not pushed this alert to the phone yet");
      return received;
    }, { timeout: 5_000, interval: 25 });
    return { questionId, payloadText: openPush(push, sub).plaintext };
  };
}

/** 起一套后台和一台已登录、已订阅推送的手机；`ais` 都在项目 `projectName` 里、开始时在干活。结束后全部收掉。 */
export async function withAlertPhone(projectName: string, ais: readonly PhoneAi[], run: (phone: AlertPhone) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "orca-alert-click-"));
  const inbox = createPushInbox();
  const core = new SceneCore(ais.map((ai, index) => {
    const pid = FIRST_PID + index;
    const cwd = `/work/social-factory-${ai.address}`;
    return terminal(ai.address, { name: ai.name, cwd, pid, foreground: { pid, name: "claude", argv: ["claude"], cwd }, status: WORKING, status_ms: Date.now() - 60_000 });
  }));
  let server: RunningServer | null = null;
  try {
    // 指到不存在的程序：后台查网址时绝不碰跑测试这台机器上真的 Tailscale。
    const env = {
      ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
      XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"),
    };
    const dist = await resolvePrebuiltBoardDist();
    const running = await bootWithDistCleanup(dist, (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, configOptions: { env, homeDir: join(root, "home") }, herdrClient: core.client, herdrDispatch: core.base.dispatch,
      projectResolver: resolverFor(projectName), sessionLocator: writeConversations(root, ais),
      // 交办人正看着看板时后台不推手机；抑制窗缩到 1 毫秒，等于他已经放下手机（页面还开着）。
      alerts: { pushFetch: inbox.fetch, rules: FAST_RULES, presence: { activeWindowMs: 1 }, privacy: { scanLines: () => Promise.resolve({ kind: "clean" }) } },
    })));
    server = running;
    await withBoardBrowserContext(IPHONE.context, async (context) => {
      context.setDefaultTimeout(8_000);
      const page = await context.newPage();
      const sub = await subscribePhone(running, await signIn(page, running));
      await run({
        page, origin: running.baseUrl, ask: createAsk(running, core, inbox, sub),
        deliverAndTap: bootPackedServiceWorker(dist.distDir, running.baseUrl).deliverAndTap,
        openPage: async (url) => { const opened = await context.newPage(); await opened.goto(url); return opened; },
      });
    });
  } finally {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

/** 开着的看板页面收到 Service Worker 发来的站内跳转消息。 */
export async function postToOpenBoard(page: Page, messages: TapOutcome["messages"]): Promise<void> {
  for (const message of messages) {
    await page.evaluate(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(message)} }))`);
  }
}

import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { expect } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { createSeg3E2eFixture } from "./board-seg3-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #572（#428-4）验收夹具：看板能加到主屏幕、Service Worker 只缓存外壳、凭证存 IndexedDB。
// 后台、假 herdr-core（AI 列表 + 一段对话，借 #82 的夹具）都是真的；看板照发布时的打包方式（vite、react 插件）
// 打出来由后台直接发。浏览器经过一条可以「拔线」的本机转发连到看板：拔线 = 浏览器上下文离线 + 转发口关掉、
// 已有连接全断，相当于手机断开 Tailscale。所有判断都从外面读：响应头和内容、页面上看得到的东西、
// 浏览器里的 Cache Storage / IndexedDB / localStorage、请求里带的凭证。
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const EXCHANGE_SPACING_MS = 1_100;
const SIGNED_IN_TIMEOUT_MS = 8_000;

/** 旧版看板把凭证原文存在 localStorage 的这个键下；已经在用的浏览器里就是这样。 */
export const LEGACY_CREDENTIAL_KEY = "orca-board.owner-token";

/** 只出现在假 AI 列表、对话、终端画面里的字：手机上任何地方都不该落盘。 */
export const BUSINESS_TEXT_MARKERS: readonly string[] = [
  "claude-live",
  "agy-wait",
  "Editing files",
  "Approve deploy",
  "History message",
  "Ready for review",
  "PLAIN_TERMINAL_SCREEN_OK",
  "demo-repo",
];

/** 在页面脚本跑之前把 IndexedDB 弄坏的两种样子：打开请求以 error 事件失败；或者一调用就抛错。 */
export type IndexedDbMode = "works" | "open-request-fails" | "open-throws";

// 弄坏的同时数一数页面试着打开 IndexedDB 的次数（每次载入页面从 0 数起）。
const OPEN_ATTEMPTS_GLOBAL = "__orcaTestIndexedDbOpenAttempts";

const BREAK_INDEXED_DB_JS: Readonly<Record<Exclude<IndexedDbMode, "works">, string>> = {
  "open-request-fails": `(() => {
    globalThis.${OPEN_ATTEMPTS_GLOBAL} = 0;
    const realOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      globalThis.${OPEN_ATTEMPTS_GLOBAL} += 1;
      const request = realOpen.apply(this, args);
      request.addEventListener("upgradeneeded", () => { request.transaction?.abort(); });
      return request;
    };
  })();`,
  "open-throws": `(() => {
    globalThis.${OPEN_ATTEMPTS_GLOBAL} = 0;
    IDBFactory.prototype.open = function () {
      globalThis.${OPEN_ATTEMPTS_GLOBAL} += 1;
      throw new DOMException("IndexedDB cannot be opened (test)", "InvalidStateError");
    };
  })();`,
};

/** IndexedDB 被弄坏的页面里，这次载入以来页面试着打开 IndexedDB 的次数。 */
export async function readIndexedDbOpenAttempts(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate(`globalThis.${OPEN_ATTEMPTS_GLOBAL} ?? -1`));
}

function isLooseCspSource(source: string): boolean {
  const lower = source.toLowerCase();
  return lower === "'unsafe-inline'" || lower === "'unsafe-eval'" || source.includes("*");
}

/** CSP 里放宽的来源：'unsafe-inline'、'unsafe-eval'、带 * 的来源。返回「指令 来源」，没有就是空数组。 */
function findLooseCspSources(policy: string): readonly string[] {
  const directives = policy.split(",").flatMap((single) => single.split(";"));
  return directives.flatMap((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/u);
    if (name === undefined || name.length === 0) return [];
    return sources.filter(isLooseCspSource).map((source) => `${name} ${source}`);
  });
}

/** 一个响应的 CSP 问题：没带 CSP（"no content-security-policy"），或带了但有放宽的来源。 */
export function describeCspProblems(label: string, policy: string | null): readonly string[] {
  if (policy === null || policy.trim().length === 0) return [`${label}: no content-security-policy`];
  return findLooseCspSources(policy).map((source) => `${label}: ${source}`);
}

/** 起假 herdr-core 和真后台，看板照发布时的方式打包后由后台发。 */
export async function startPwaServer(rootDir: string): Promise<RunningServer> {
  const fixture = createSeg3E2eFixture(rootDir);
  const distDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  return startServer({
    boardDistDir: distDir,
    configOptions: {
      env: {
        ORCA_HOME: fixture.orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fixture.fakeHcBin,
        HC_SESSION: "isolated-board-pwa-shell-572", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: fixture.sessionLocator,
  });
}

interface CuttableLink {
  readonly baseUrl: string;
  cut(): void;
}

// 浏览器和后台之间的一条本机 TCP 转发；cut() 之后端口不再接、已有连接全断。
async function startCuttableLink(target: URL): Promise<CuttableLink> {
  const sockets = new Set<Socket>();
  const listener = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    sockets.add(client);
    sockets.add(upstream);
    const drop = (): void => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("error", drop).on("close", drop);
    upstream.on("error", drop).on("close", drop);
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    listener.once("error", rejectListen);
    listener.listen(0, "127.0.0.1", () => { listener.off("error", rejectListen); resolveListen(); });
  });
  const address = listener.address();
  if (address === null || typeof address === "string") throw new Error("cuttable link did not bind");
  let isCut = false;
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    cut(): void {
      if (isCut) return;
      isCut = true;
      listener.close();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  };
}

interface PwaPageOptions {
  /** 旧版看板留在 localStorage 里的凭证（打开前就已经在这个浏览器里）。 */
  readonly legacyToken?: string;
  readonly indexedDb?: IndexedDbMode;
}

interface PwaPage {
  readonly page: Page;
  readonly context: BrowserContext;
  /** 这一页发出的接口请求里带过的凭证（Authorization: Bearer 后面那段），按出现先后去重。 */
  bearerTokens(): readonly string[];
}

export interface PwaBoardEnv {
  /** 手机看到的看板地址（经过可拔线的转发）。 */
  readonly origin: string;
  readonly ownerToken: string;
  openPage(options?: PwaPageOptions): Promise<PwaPage>;
  /** 打开带一次性码的地址完成配对，等到 AI 列表出来；返回看板拿到的凭证。 */
  signIn(target: PwaPage): Promise<string>;
  /** 不经浏览器换一个看板凭证（模拟旧版看板早先换到、存在 localStorage 里的那个）。 */
  issueBoardToken(): Promise<string>;
  /** 拔线：浏览器上下文离线，转发口关掉。 */
  cutNetwork(target: PwaPage): Promise<void>;
}

const CodeSchema = z.object({ code: z.string() });
const TokenSchema = z.object({ token: z.string() });

async function mintOneTimeCode(server: RunningServer): Promise<string> {
  const res = await fetch(`${server.baseUrl}/api/auth/one-time-code`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  if (res.status !== 200) throw new Error(`one-time code request failed: ${String(res.status)}`);
  return parseJson(await res.text(), CodeSchema).code;
}

/** 等到 AI 列表出来（已配对、能进看板）。 */
export async function waitForSignedIn(page: Page): Promise<void> {
  await page.getByTestId("project-list").waitFor({ state: "visible", timeout: SIGNED_IN_TIMEOUT_MS });
}

async function openPwaPage(browser: Browser, origin: string, options: PwaPageOptions): Promise<PwaPage> {
  const legacy = options.legacyToken;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: "zh-CN",
    ...(legacy !== undefined
      ? { storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: LEGACY_CREDENTIAL_KEY, value: legacy }] }] } }
      : {}),
  });
  const mode = options.indexedDb ?? "works";
  if (mode !== "works") await context.addInitScript({ content: BREAK_INDEXED_DB_JS[mode] });
  const page = await context.newPage();
  const seen: string[] = [];
  page.on("request", (request) => {
    const auth = request.headers()["authorization"];
    if (auth?.startsWith("Bearer ") !== true) return;
    const token = auth.slice("Bearer ".length);
    if (!seen.includes(token)) seen.push(token);
  });
  return { page, context, bearerTokens: () => [...seen] };
}

function createEnv(server: RunningServer, link: CuttableLink, browser: Browser): PwaBoardEnv {
  // 换码接口全局限速每秒 1 次：两次换码之间留够间隔。
  let lastExchangeAt = 0;
  const waitForExchangeSlot = async (): Promise<void> => {
    const waitMs = lastExchangeAt + EXCHANGE_SPACING_MS - Date.now();
    if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
  };
  return {
    origin: link.baseUrl,
    ownerToken: server.ownerToken,
    openPage: (options: PwaPageOptions = {}) => openPwaPage(browser, link.baseUrl, options),
    async signIn(target: PwaPage): Promise<string> {
      await waitForExchangeSlot();
      const code = await mintOneTimeCode(server);
      await target.page.goto(`${link.baseUrl}/#code=${encodeURIComponent(code)}`);
      await waitForSignedIn(target.page);
      lastExchangeAt = Date.now();
      const tokens = target.bearerTokens();
      if (tokens.length !== 1 || tokens[0] === undefined) {
        throw new Error(`expected the board to use exactly one credential after pairing, saw ${String(tokens.length)}`);
      }
      return tokens[0];
    },
    async issueBoardToken(): Promise<string> {
      await waitForExchangeSlot();
      const code = await mintOneTimeCode(server);
      const res = await fetch(`${server.baseUrl}/api/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
        body: JSON.stringify({ code }),
      });
      lastExchangeAt = Date.now();
      if (res.status !== 200) throw new Error(`code exchange failed: ${String(res.status)}`);
      return parseJson(await res.text(), TokenSchema).token;
    },
    async cutNetwork(target: PwaPage): Promise<void> {
      await target.context.setOffline(true);
      link.cut();
    },
  };
}

/** 起后台、可拔线的转发和浏览器；结束时全部关掉、删临时目录。 */
export async function withPwaBoard(run: (env: PwaBoardEnv) => Promise<void>): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-pwa-572-"));
  let server: RunningServer | null = null;
  let link: CuttableLink | null = null;
  let browser: Browser | null = null;
  try {
    server = await startPwaServer(rootDir);
    link = await startCuttableLink(new URL(server.baseUrl));
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    await run(createEnv(server, link, browser));
  } finally {
    if (browser !== null) await browser.close();
    if (link !== null) link.cut();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const WorkerStateSchema = z.string();
const ControlledSchema = z.boolean();

const ACTIVE_WORKER_STATE_JS = `navigator.serviceWorker.getRegistration().then((r) => r?.active?.state ?? "none")`;
const IS_CONTROLLED_JS = `navigator.serviceWorker.controller !== null`;

/**
 * 等这页被 Service Worker 接管：先等 Service Worker 装好、激活；激活了还没接管当前页，就在网络通着时
 * 刷新一次（像人再打开一次看板），再等接管。
 */
export async function waitForServiceWorkerControl(page: Page): Promise<void> {
  await expect.poll(async () => WorkerStateSchema.parse(await page.evaluate(ACTIVE_WORKER_STATE_JS)), {
    message: "the board's service worker is installed and activated (getRegistration().active.state)",
    timeout: 5_000,
  }).toBe("activated");
  if (!ControlledSchema.parse(await page.evaluate(IS_CONTROLLED_JS))) {
    await page.reload();
    await waitForSignedIn(page);
  }
  await expect.poll(async () => ControlledSchema.parse(await page.evaluate(IS_CONTROLLED_JS)), {
    message: "the page is controlled by the service worker (navigator.serviceWorker.controller is not null)",
    timeout: 5_000,
  }).toBe(true);
}

/** 接管这页的 Service Worker 脚本地址。 */
export async function readControllerScriptUrl(page: Page): Promise<string> {
  return z.string().parse(await page.evaluate(`navigator.serviceWorker.controller?.scriptURL ?? ""`));
}

const IndexedDbRecordSchema = z.object({ database: z.string(), store: z.string(), key: z.string(), value: z.string() });
export type IndexedDbRecord = z.infer<typeof IndexedDbRecordSchema>;

// 每条记录的键和值都转成文字：字符串原样，其余用 JSON。
const READ_INDEXED_DB_JS = `(async () => {
  const done = (request) => new Promise((resolveRequest, rejectRequest) => {
    request.onsuccess = () => resolveRequest(request.result);
    request.onerror = () => rejectRequest(request.error);
  });
  const show = (v) => (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));
  const out = [];
  for (const info of await indexedDB.databases()) {
    if (typeof info.name !== "string") continue;
    const db = await done(indexedDB.open(info.name));
    for (const storeName of [...db.objectStoreNames]) {
      const store = db.transaction(storeName, "readonly").objectStore(storeName);
      const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
      keys.forEach((key, i) => out.push({ database: info.name, store: storeName, key: show(key), value: show(values[i]) }));
    }
    db.close();
  }
  return out;
})()`;

/** 这个看板来源下 IndexedDB 里的全部记录。 */
export async function readIndexedDbRecords(page: Page): Promise<readonly IndexedDbRecord[]> {
  return z.array(IndexedDbRecordSchema).parse(await page.evaluate(READ_INDEXED_DB_JS));
}

const StorageEntrySchema = z.object({ key: z.string(), value: z.string() });
export type StorageEntry = z.infer<typeof StorageEntrySchema>;

/** 这个看板来源下 localStorage 的全部键值。 */
export async function readLocalStorage(page: Page): Promise<readonly StorageEntry[]> {
  return z.array(StorageEntrySchema).parse(
    await page.evaluate(`Object.keys(localStorage).map((key) => ({ key, value: localStorage.getItem(key) ?? "" }))`),
  );
}

/** Cache Storage 里每一条缓存的请求地址（全部缓存）。 */
export async function readCacheStorageUrls(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate(`(async () => {
    const urls = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) urls.push(request.url);
    }
    return urls;
  })()`));
}

/** 记录里带着这个凭证的条数（键或值里出现凭证原文）。 */
export function recordsHolding(records: readonly IndexedDbRecord[], token: string): number {
  return records.filter((record) => record.key.includes(token) || record.value.includes(token)).length;
}

/** localStorage 里还带着这个凭证的键。 */
export function storageKeysHolding(entries: readonly StorageEntry[], token: string): readonly string[] {
  return entries.filter((entry) => entry.value.includes(token) || entry.key.includes(token)).map((entry) => entry.key);
}

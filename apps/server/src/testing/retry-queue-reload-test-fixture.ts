import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { expect } from "vitest";
import { z } from "zod";
import {
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "../board-composer-slash-picker-test-fixture.ts";
import { U5_MOBILE } from "../board-conversation-u5-test-fixture.ts";
import {
  readIndexedDbRecords,
  readLocalStorage,
  waitForServiceWorkerControl,
  waitForSignedIn,
} from "../board-pwa-shell-test-fixture.ts";
import { listDevicesOk, revokeDeviceOk } from "../device-revoke-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import {
  startFakeHerdrServer,
  wireTerminalToSpec,
  type FakeHerdrServerHandle,
} from "./fake-herdr-server.ts";

const AGENT_ID = "m1:t1";
const READY_REPLY_TOKEN = "RETRY_QUEUE_RELOAD_READY_MARK";
const SESSION_ID = "sess-retry-queue-reload";

const RpcSendSchema = z.object({ text: z.string() });
const HttpSendSchema = z.object({ text: z.string(), messageId: z.string() });
const ZoomCheckSchema = z.object({ small: z.array(z.string()), viewportScale: z.number() });
const SwDraftTraceSchema = z.object({
  takeCount: z.number().int().nonnegative(),
  replyCount: z.number().int().nonnegative(),
  ackCount: z.number().int().nonnegative(),
  lastReplyHandoffId: z.string().nullable(),
  replyAppliedAndRendered: z.boolean(),
});

interface HeldTerminalSend {
  readonly entered: Promise<void>;
  release(): void;
}

interface RetryReloadSendGate {
  failing: boolean;
  attempts: number;
  failures: number;
  readonly delivered: string[];
  holdNext(): HeldTerminalSend;
}

interface ObservedSendRequest {
  readonly text: string;
  readonly messageId: string;
}

interface MobileRetryPage {
  readonly page: Page;
  sentRequestsFor(text: string): readonly ObservedSendRequest[];
}

interface RetryQueueReloadBoard {
  readonly sendGate: RetryReloadSendGate;
  openMobilePage(): Promise<MobileRetryPage>;
  revokePairedDevices(): Promise<void>;
  pairAgain(page: Page): Promise<void>;
}

const EARLY_BOOT_STORAGE_JS = `(() => {
  const collect = (store) => Object.keys(store).map((k) => k + ":" + (store.getItem(k) ?? ""));
  window.__orcaRetryEarlyStorage = JSON.stringify({ l: collect(localStorage), s: collect(sessionStorage) });

  const trace = {
    takeCount: 0,
    replyCount: 0,
    ackCount: 0,
    lastReplyHandoffId: null,
    replyAppliedAndRendered: false,
  };
  window.__orcaSwDraftTrace = trace;

  const OrigChannel = window.MessageChannel;
  const port1ByPort2 = new WeakMap();
  if (typeof OrigChannel === "function") {
    const WrappedChannel = function MessageChannel() {
      const ch = new OrigChannel();
      port1ByPort2.set(ch.port2, ch.port1);
      return ch;
    };
    WrappedChannel.prototype = OrigChannel.prototype;
    window.MessageChannel = WrappedChannel;
  }

  const markRenderedAfterReply = () => {
    if (typeof OrigChannel !== "function") {
      trace.replyAppliedAndRendered = true;
      return;
    }
    const hop1 = new OrigChannel();
    hop1.port1.onmessage = () => {
      hop1.port1.close();
      hop1.port2.close();
      const hop2 = new OrigChannel();
      hop2.port1.onmessage = () => {
        hop2.port1.close();
        hop2.port2.close();
        trace.replyAppliedAndRendered = true;
      };
      hop2.port2.postMessage(0);
    };
    hop1.port2.postMessage(0);
  };

  const onMaybeDraftReply = (data) => {
    if (!data || typeof data !== "object" || data.type !== "orca:unsent-drafts-reply") return;
    trace.replyCount += 1;
    trace.lastReplyHandoffId = typeof data.handoffId === "string" ? data.handoffId : null;
    markRenderedAfterReply();
  };

  if (navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === "function") {
    navigator.serviceWorker.addEventListener("message", (ev) => { onMaybeDraftReply(ev.data); });
  }

  const swProto =
    (typeof ServiceWorker === "function" && ServiceWorker.prototype) ||
    (navigator.serviceWorker && navigator.serviceWorker.controller
      ? Object.getPrototypeOf(navigator.serviceWorker.controller)
      : null);
  if (swProto && typeof swProto.postMessage === "function") {
    const origPost = swProto.postMessage;
    swProto.postMessage = function patchedSwPostMessage(message, transfer) {
      if (message && typeof message === "object") {
        if (message.type === "orca:take-unsent-drafts") {
          trace.takeCount += 1;
          const port2 = Array.isArray(transfer) ? transfer[0] : undefined;
          const port1 = port2 ? port1ByPort2.get(port2) : undefined;
          if (port1 && typeof port1.addEventListener === "function") {
            port1.addEventListener("message", (ev) => { onMaybeDraftReply(ev.data); });
          }
        } else if (message.type === "orca:ack-unsent-drafts") {
          trace.ackCount += 1;
        }
      }
      return arguments.length > 1 ? origPost.call(this, message, transfer) : origPost.call(this, message);
    };
  }
})()`;

const DUMP_EPHEMERAL_AND_CACHES_JS = `(async () => {
  const sessionPairs = Object.keys(sessionStorage).map((k) => k + ":" + (sessionStorage.getItem(k) ?? ""));
  const cachedItems = [];
  for (const cacheKey of await caches.keys()) {
    const opened = await caches.open(cacheKey);
    for (const req of await opened.keys()) {
      const hit = await opened.match(req);
      cachedItems.push({
        cacheKey,
        rawUrl: req.url,
        plainUrl: decodeURIComponent(req.url),
        payload: hit ? await hit.text() : "",
      });
    }
  }
  return JSON.stringify({
    early: window.__orcaRetryEarlyStorage ?? "",
    sessionPairs,
    cachedItems,
  });
})()`;

const CHECK_INPUT_FONT_SIZE_JS = `(() => {
  const controls = Array.from(document.querySelectorAll("input, textarea, select, [contenteditable='true']"));
  const under16 = [];
  for (const node of controls) {
    if (node.getClientRects().length === 0) continue;
    const px = parseFloat(getComputedStyle(node).fontSize);
    if (px < 16) under16.push((node.getAttribute("data-testid") ?? node.tagName) + "=" + String(px));
  }
  return { small: under16, viewportScale: window.visualViewport ? window.visualViewport.scale : 1 };
})()`;

function buildTransientRpcError(seq: number): Error {
  if (seq % 2 === 1) {
    const unavailable = new Error("terminal temporarily unavailable");
    return Object.assign(unavailable, { code: -32001, data: { kind: "unavailable" } });
  }
  return new Error("peer socket reset");
}

function makeHoldLatch(): { readonly latch: HeldTerminalSend; readonly pause: () => Promise<void> } {
  let onArrive = (): void => undefined;
  let onOpen = (): void => undefined;
  const entered = new Promise<void>((r) => { onArrive = r; });
  const barrier = new Promise<void>((r) => { onOpen = r; });
  return {
    latch: { entered, release: () => { onOpen(); } },
    pause: async () => { onArrive(); await barrier; },
  };
}

function makeSendRpcOverride(
  gate: RetryReloadSendGate,
  pauses: Array<() => Promise<void>>,
  convFile: string,
): (params: unknown) => Promise<unknown> {
  return async (params) => {
    gate.attempts += 1;
    const pause = pauses.shift();
    if (pause !== undefined) await pause();
    if (gate.failing) {
      gate.failures += 1;
      throw buildTransientRpcError(gate.failures);
    }
    const content = RpcSendSchema.parse(params).text;
    gate.delivered.push(content);
    const record = { type: "user", timestamp: new Date().toISOString(), message: { content } };
    appendFileSync(convFile, `${JSON.stringify(record)}\n`, "utf8");
    return { started: true, status: "ok", turn: 1 + gate.delivered.length };
  };
}

function writeInitialTranscript(convFile: string, baseMs: number): void {
  const records = [
    { type: "user", timestamp: new Date(baseMs).toISOString(), message: { content: "Start check." } },
    {
      type: "assistant",
      timestamp: new Date(baseMs + 500).toISOString(),
      message: { content: [{ type: "text", text: `${READY_REPLY_TOKEN} ok.` }] },
    },
  ];
  writeFileSync(convFile, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function launchSingleClaudeHerdr(
  workDir: string,
  baseMs: number,
  onSend: (params: unknown) => Promise<unknown>,
): Promise<FakeHerdrServerHandle> {
  const cliArgv = ["claude"];
  const hostPid = process.pid;
  const fgProcess = { argv: cliArgv, cwd: workDir, name: "claude", pid: hostPid };
  const idleState = { app: "claude-code", state: "idle" };
  const rawTerminal = {
    address: "t1",
    argv: cliArgv,
    created_ms: baseMs,
    cwd: workDir,
    foreground: fgProcess,
    labels: {},
    name: "duty-coordinator",
    parent: null,
    pid: hostPid,
    reported: true,
    state: "live",
    status: idleState,
    status_ms: baseMs + 2_000,
    title: "",
    turn: 1,
  };
  return startFakeHerdrServer({
    coreInfo: { id: "retry-reload-core", name: "retry-reload-host" },
    terminals: [wireTerminalToSpec(rawTerminal, "RETRY_RELOAD_SCREEN")],
    handlers: { "terminal.send": onSend },
  });
}

export async function tapOpenAgentConversation(page: Page): Promise<void> {
  const drawerBtn = page.getByTestId("mobile-drawer-trigger").filter({ visible: true });
  const container =
    (await drawerBtn.count()) > 0
      ? (await drawerBtn.first().tap(), page.getByRole("dialog").first())
      : page.getByTestId(/^(?:sidebar-)?project-list$/u).filter({ visible: true }).first();
  await container.waitFor({ state: "visible", timeout: 5_000 });
  const collapsed = container
    .locator('[data-testid^="project-row-"] [aria-expanded="false"]')
    .filter({ visible: true });
  while ((await collapsed.count()) > 0) {
    await collapsed.first().tap();
  }
  await container.getByTestId(`agent-open-${AGENT_ID}`).first().tap();
  await page.getByTestId("conversation-view").getByText(READY_REPLY_TOKEN).waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

export async function tapSendFromComposer(page: Page, text: string): Promise<void> {
  const box = page.getByTestId("composer-textarea");
  await box.tap();
  await box.fill(text);
  await page.getByTestId("composer-send-button").tap();
}

export async function assertMobileInputsAvoidIosAutoZoom(page: Page): Promise<void> {
  const result = ZoomCheckSchema.parse(await page.evaluate(CHECK_INPUT_FONT_SIZE_JS));
  expect(result.small).toEqual([]);
  expect(result.viewportScale).toBe(1);
}

export async function expectFourStoragesFreeOfMarkers(
  page: Page,
  markers: readonly string[],
  stage: string,
): Promise<void> {
  const [localItems, idbItems, ephemeralJson] = await Promise.all([
    readLocalStorage(page),
    readIndexedDbRecords(page),
    page.evaluate(DUMP_EPHEMERAL_AND_CACHES_JS),
  ]);
  const combined = JSON.stringify({
    localItems,
    idbItems,
    ephemeral: z.string().parse(ephemeralJson),
  });
  for (const needle of markers) {
    expect(combined, `${stage}: raw "${needle}" leaked to storage`).not.toContain(needle);
    expect(combined, `${stage}: encoded "${needle}" leaked to storage`).not.toContain(encodeURIComponent(needle));
  }
}

async function openTouchPage(browser: Browser, server: RunningServer): Promise<MobileRetryPage> {
  const context = await browser.newContext({
    viewport: { ...U5_MOBILE },
    locale: "zh-CN",
    hasTouch: true,
    isMobile: true,
  });
  await context.addInitScript({ content: EARLY_BOOT_STORAGE_JS });
  const recorded: ObservedSendRequest[] = [];
  const targetPath = `/api/agents/${AGENT_ID}/messages`;
  context.on("request", (req) => {
    if (req.method() !== "POST" || decodeURIComponent(new URL(req.url()).pathname) !== targetPath) return;
    const parsed = HttpSendSchema.safeParse(req.postDataJSON());
    if (parsed.success) recorded.push(parsed.data);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(await freshLoginUrl(server));
  await waitForSignedIn(page);
  await waitForServiceWorkerControl(page);
  await tapOpenAgentConversation(page);
  return {
    page,
    sentRequestsFor: (text) => recorded.filter((item) => item.text === text),
  };
}

async function hasSwDraftRestoreSettled(page: Page): Promise<boolean> {
  const raw = await page.evaluate("window.__orcaSwDraftTrace ?? null");
  const parsed = SwDraftTraceSchema.safeParse(raw);
  if (!parsed.success) return false;
  const trace = parsed.data;
  const ackSatisfied = trace.lastReplyHandoffId === null || trace.ackCount >= 1;
  return trace.takeCount >= 1 && trace.replyCount >= 1 && ackSatisfied && trace.replyAppliedAndRendered;
}

export async function waitForSwDraftRestoreSettled(page: Page): Promise<void> {
  await expect
    .poll(() => hasSwDraftRestoreSettled(page), {
      timeout: 6_000,
      message: "service worker draft take/reply cycle did not settle",
    })
    .toBe(true);
}

export async function reloadMobileConversation(page: Page, onFrameNavigated?: () => void): Promise<void> {
  // 刷新前开着对话的，刷新后自动回到那个对话，手机上看不见列表；没开着的照旧等列表。
  const conversation = page.getByTestId("conversation-view");
  const hadConversation = await conversation.isVisible();
  await page.evaluate("window.__orcaPreReloadFlag = 1");
  if (onFrameNavigated !== undefined) {
    const handler = (): void => {
      page.off("framenavigated", handler);
      onFrameNavigated();
    };
    page.on("framenavigated", handler);
  }
  await page.reload();
  onFrameNavigated?.();
  if (hadConversation) await conversation.waitFor({ state: "visible", timeout: 8_000 });
  else await waitForSignedIn(page);
  expect(z.boolean().parse(await page.evaluate("window.__orcaPreReloadFlag === undefined"))).toBe(true);
  expect(z.boolean().parse(await page.evaluate("navigator.serviceWorker.controller !== null"))).toBe(true);
}

export async function withRetryQueueReloadBoard(
  run: (board: RetryQueueReloadBoard) => Promise<void>,
): Promise<void> {
  const pauses: Array<() => Promise<void>> = [];
  const sendGate: RetryReloadSendGate = {
    failing: false,
    attempts: 0,
    failures: 0,
    delivered: [],
    holdNext: () => {
      const { latch, pause } = makeHoldLatch();
      pauses.push(pause);
      return latch;
    },
  };
  const handles: FakeHerdrServerHandle[] = [];
  try {
    await withServerAndBrowser(
      "orca-retry-reload-",
      async (rootDir) => {
        const baseMs = Date.now() - 60_000;
        const workDir = join(rootDir, "demo-retry-studio");
        mkdirSync(workDir, { recursive: true });
        const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
        writeInitialTranscript(convFile, baseMs);
        const core = await launchSingleClaudeHerdr(
          workDir,
          baseMs,
          makeSendRpcOverride(sendGate, pauses, convFile),
        );
        handles.push(core);
        return startBoardServer(rootDir, {
          hcBin: core.hcBin,
          convFile,
          sessionId: SESSION_ID,
          hcSession: "isolated-retry-queue-reload-e2e",
        });
      },
      async (server, browser) => {
        await run({
          sendGate,
          openMobilePage: () => openTouchPage(browser, server),
          revokePairedDevices: async () => {
            const out = await listDevicesOk(server);
            for (const item of out.devices) await revokeDeviceOk(server, item.id);
          },
          pairAgain: async (page) => {
            await page.goto(await freshLoginUrl(server));
            await waitForSignedIn(page);
          },
        });
      },
    );
  } finally {
    for (const h of handles.splice(0)) await h.close();
  }
}

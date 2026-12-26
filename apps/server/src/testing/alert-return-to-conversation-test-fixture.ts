import { once } from "node:events";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  ListQuestionsOutputSchema,
  SubscribePushOutputSchema,
  parseJson,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { registerSeg5Question } from "../board-seg5-test-fixture.ts";
import { EXCHANGE_GAP_MS, api, createClock, statusAndCode, type TestClock } from "../device-pairing-test-fixture.ts";
import { pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { REPO_PROJECT_ID } from "../service/board-activity-1124-test-fixture.ts";
import { bootPackedServiceWorker, postToOpenBoard, type PhoneAi } from "./alert-click-destination-test-fixture.ts";
import type { AlertWindows, AskKind } from "./alert-question-landing-test-fixture.ts";
import {
  createPushInbox,
  createSubscription,
  openPush,
  subscribeBody,
  type FakeSubscription,
  type PushInbox,
} from "./alerts-push-inbox-test-fixture.ts";
import { IPHONE, press, type BoardDevice, type ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle, type FakeHerdrTerminalSpec } from "./fake-herdr-server.ts";

export { IPHONE };

export const DESKTOP_1280: BoardDevice = {
  label: "Desktop 1280x800 mouse",
  touch: false,
  context: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "zh-CN" },
};

export type ReturnSubSurface = "terminal" | "old_session" | "session_list";

export interface ReturnAi extends PhoneAi {
  readonly previousConversation?: readonly ClaudeRecord[];
  /** Runs a bare shell, so the board lists it as a plain terminal. */
  readonly plainShell?: true;
}

export interface ReturnSceneOptions {
  readonly projectName: string;
  readonly ais: readonly ReturnAi[];
  readonly windows: AlertWindows;
  readonly device?: BoardDevice;
  readonly onBrowserPost?: (
    record: { readonly receivedAtMs: number; readonly path: string },
    deliver: () => void,
  ) => void;
}

interface TimestampedAttachChunk {
  readonly atMs: number;
  readonly bytes: Buffer;
}

interface TimestampedPostRequest {
  readonly atMs: number;
  readonly path: string;
  bodyBytes: number;
}

interface InputBaselineMark {
  readonly address: string;
  readonly attachChunkCount: number;
  readonly rpcCount: number;
  readonly postCount: number;
}

interface RecordedInputSince {
  readonly attachBytes: string;
  readonly attachHex: string;
  readonly inputRpcMethods: readonly string[];
  readonly inputPostPaths: readonly string[];
  readonly inputPostBodyBytes: readonly number[];
  readonly firstAttachByteAtMs: number | null;
  readonly firstInputRpcAtMs: number | null;
  readonly firstInputPostAtMs: number | null;
}

export interface ReturnAlertBackend {
  readonly server: RunningServer;
  readonly clock: TestClock;
  readonly appendCurrentRecords: (ai: ReturnAi, records: readonly ClaudeRecord[]) => void;
  readonly waitForAlert: (count: number) => Promise<string>;
  readonly registerQuestion: (ai: ReturnAi, question: unknown) => Promise<string>;
  readonly block: (ai: ReturnAi, kind: AskKind) => Promise<void>;
  readonly resume: (ai: ReturnAi) => Promise<void>;
  readonly listQuestions: () => Promise<readonly PendingQuestion[]>;
  readonly answer: (questionId: string, answer: unknown) => Promise<{ readonly status: number; readonly code: string }>;
  readonly attachTextOf: (ai: ReturnAi) => string;
  readonly markInput: (ai: ReturnAi) => InputBaselineMark;
  readonly inputSince: (mark: InputBaselineMark) => RecordedInputSince;
}

export interface ReturnBoardHandle {
  readonly device: BoardDevice;
  readonly page: Page;
  readonly pageErrors: readonly string[];
  readonly openConversation: (ai: ReturnAi) => Promise<Locator>;
  readonly openSurface: (ai: ReturnAi, surface: ReturnSubSurface) => Promise<void>;
  readonly tapWhileOpen: (payloadText: string) => Promise<void>;
}

const FIRST_PID = 64_001;
const WORKING_STATUS: HerdrStatus = { state: "working", app: "claude-code", msg: "Reading files" };
const INPUT_RPC_METHODS = new Set(["terminal.send", "terminal.interrupt", "terminal.keys"]);
const monotonicWallMs = (): number => performance.timeOrigin + performance.now();

async function queryPendingQuestions(server: RunningServer, bearerToken: string): Promise<readonly PendingQuestion[]> {
  const reply = await api(server, "GET", "/questions", { token: bearerToken });
  if (reply.status !== 200) {
    throw new Error(`GET /questions unexpected status ${String(reply.status)}: ${reply.text}`);
  }
  return parseJson(reply.text, ListQuestionsOutputSchema).questions;
}

async function postQuestionAnswer(
  server: RunningServer,
  bearerToken: string,
  targetQuestionId: string,
  submittedAnswer: unknown,
): Promise<{ readonly status: number; readonly code: string }> {
  const path = `/questions/${encodeURIComponent(targetQuestionId)}/answer`;
  const reply = await api(server, "POST", path, { token: bearerToken, body: { answer: submittedAnswer } });
  if (reply.status === 200) return { status: 200, code: "" };
  return statusAndCode(reply);
}

const curSessionIdOf = (ai: ReturnAi): string => `sess-cur-${ai.address}`;
const oldSessionIdOf = (ai: ReturnAi): string => `sess-old-${ai.address}`;
const curFileOf = (root: string, ai: ReturnAi): string => join(root, `${curSessionIdOf(ai)}.jsonl`);
const oldFileOf = (root: string, ai: ReturnAi): string => join(root, `${oldSessionIdOf(ai)}.jsonl`);

function writeJsonlRecords(filePath: string, records: readonly Readonly<Record<string, unknown>>[]): void {
  appendFileSync(filePath, records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
}

function createMultiSessionLocator(root: string, ais: readonly ReturnAi[]): SessionLocatorPort {
  for (const ai of ais) {
    if (ai.previousConversation !== undefined) {
      writeJsonlRecords(oldFileOf(root, ai), ai.previousConversation);
    }
    writeJsonlRecords(curFileOf(root, ai), ai.conversation);
  }
  return {
    locate: (target) => {
      const ai = ais[(target.rootPid ?? 0) - FIRST_PID];
      if (ai === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({
        kind: "located",
        session: {
          provider: "claude_code",
          sessionId: ConversationSessionIdSchema.parse(curSessionIdOf(ai)),
          filePath: curFileOf(root, ai),
          fullFilePath: null,
          fileExists: true,
        },
      });
    },
  };
}

function seedStoredSessions(server: RunningServer, clock: TestClock, root: string, ais: readonly ReturnAi[]): void {
  for (const ai of ais) {
    if (ai.plainShell === true) continue;
    const agentId = AgentIdSchema.parse(ai.id);
    if (ai.previousConversation !== undefined) {
      server.store.upsertConversationSession({
        agentId,
        sessionId: ConversationSessionIdSchema.parse(oldSessionIdOf(ai)),
        provider: "claude_code",
        filePath: oldFileOf(root, ai),
        fullFilePath: null,
        nowIso: clock.offsetIso(-3_600_000),
        title: "archived-session",
        markCurrent: false,
        recordActivity: true,
      });
    }
    server.store.upsertConversationSession({
      agentId,
      sessionId: ConversationSessionIdSchema.parse(curSessionIdOf(ai)),
      provider: "claude_code",
      filePath: curFileOf(root, ai),
      fullFilePath: null,
      nowIso: clock.offsetIso(-60_000),
      title: "current-session",
      markCurrent: true,
      recordActivity: true,
    });
  }
}

function buildTerminalSpecs(ais: readonly ReturnAi[], nowMs: number): readonly FakeHerdrTerminalSpec[] {
  return ais.map((ai, index) => {
    const pid = FIRST_PID + index;
    const cwd = `/work/social-factory-${ai.address}`;
    const program = ai.plainShell === true ? "zsh" : "claude";
    return {
      address: ai.address,
      name: ai.name,
      cwd,
      pid,
      argv: [program],
      foreground: { pid, name: program, argv: [program], cwd },
      createdMs: nowMs - 120_000,
      statusMs: nowMs - 60_000,
      turn: 1,
      ...(ai.plainShell === true ? {} : { reported: true, status: WORKING_STATUS }),
      cols: 80,
      rows: 24,
    };
  });
}

async function subscribeMobilePush(server: RunningServer, token: string): Promise<FakeSubscription> {
  const sub = createSubscription("web.push.apple.com", "phone");
  const res = await api(server, "POST", "/alerts/push/subscribe", {
    token,
    body: subscribeBody(sub, "mobile"),
  });
  if (res.status !== 200) {
    throw new Error(`subscribing push failed (${String(res.status)}): ${res.text}`);
  }
  parseJson(res.text, SubscribePushOutputSchema);
  return sub;
}

async function updateAiStatus(
  server: RunningServer,
  fakeHerdr: FakeHerdrServerHandle,
  clock: TestClock,
  lastStatusMsByTerminal: Map<string, number>,
  ai: ReturnAi,
  status: HerdrStatus,
  expectedBoardStatus: "waiting" | "working",
): Promise<void> {
  const prevMs = lastStatusMsByTerminal.get(ai.address);
  const statusMs = prevMs === undefined ? clock.now().getTime() : Math.max(clock.now().getTime(), prevMs + 1);
  lastStatusMsByTerminal.set(ai.address, statusMs);
  const sinceIso = new Date(statusMs).toISOString();
  fakeHerdr.patchTerminal(ai.address, { status, statusMs });
  fakeHerdr.emitEvent({
    type: "status",
    terminal: ai.address,
    data: { status, reported: true, status_ms: statusMs },
  });
  const agentId = AgentIdSchema.parse(ai.id);
  await vi.waitFor(() => {
    const summary = server.boardService.getAgentRuntime(agentId)?.summary;
    if (summary?.status !== expectedBoardStatus || summary.statusSince !== sinceIso) {
      throw new Error(`boardService has not applied ${expectedBoardStatus} status yet`);
    }
  }, { timeout: 4_000, interval: 15 });
}

function issueHookTokenForAgent(server: RunningServer, rawAgentId: string): string {
  const boundAgentId = AgentIdSchema.parse(rawAgentId);
  return server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: boundAgentId },
    300,
    { origin: "restricted_hook", boundAgentId },
  ).token;
}

function createReturnBackendHandle(params: {
  readonly root: string;
  readonly server: RunningServer;
  readonly clock: TestClock;
  readonly fakeHerdr: FakeHerdrServerHandle;
  readonly inbox: PushInbox;
  readonly sub: FakeSubscription;
  readonly phoneToken: string;
  readonly attachChunks: ReadonlyMap<string, readonly TimestampedAttachChunk[]>;
  readonly postRequests: readonly TimestampedPostRequest[];
  readonly rpcTimestamps: readonly number[];
}): ReturnAlertBackend {
  const { root, server, clock, fakeHerdr, inbox, sub, phoneToken, attachChunks, postRequests, rpcTimestamps } = params;
  const lastStatusMsByTerminal = new Map<string, number>();
  const attachChunksOf = (address: string): readonly TimestampedAttachChunk[] => attachChunks.get(address) ?? [];
  const attachBufferOf = (address: string): Buffer =>
    Buffer.concat(attachChunksOf(address).map((chunk) => chunk.bytes));

  return {
    server,
    clock,
    appendCurrentRecords: (ai, records) => {
      writeJsonlRecords(curFileOf(root, ai), records);
    },
    waitForAlert: (indexOneBased) =>
      vi.waitFor(() => {
        const encrypted = inbox.to(sub.endpoint)[indexOneBased - 1];
        if (encrypted === undefined) throw new Error("push inbox has not received expected alert");
        return openPush(encrypted, sub).plaintext;
      }, { timeout: 5_000, interval: 25 }),
    registerQuestion: (ai, question) => registerSeg5Question(server, issueHookTokenForAgent(server, ai.id), question),
    block: (ai, kind) =>
      updateAiStatus(
        server,
        fakeHerdr,
        clock,
        lastStatusMsByTerminal,
        ai,
        { state: "blocked", app: "claude-code", kind, msg: "Waiting for owner" },
        "waiting",
      ),
    resume: (ai) => updateAiStatus(server, fakeHerdr, clock, lastStatusMsByTerminal, ai, WORKING_STATUS, "working"),
    listQuestions: () => queryPendingQuestions(server, phoneToken),
    answer: (questionId, answer) => postQuestionAnswer(server, phoneToken, questionId, answer),
    attachTextOf: (ai) => attachBufferOf(ai.address).toString("utf8"),
    markInput: (ai) => ({
      address: ai.address,
      attachChunkCount: attachChunksOf(ai.address).length,
      rpcCount: fakeHerdr.getCalls().length,
      postCount: postRequests.length,
    }),
    inputSince: (mark) => {
      const chunks = attachChunksOf(mark.address).slice(mark.attachChunkCount);
      const attachBuffer = Buffer.concat(chunks.map((chunk) => chunk.bytes));
      const matchedPosts = postRequests
        .slice(mark.postCount)
        .filter((req) => /\/screen\/input$|\/messages$/u.test(req.path));
      const calls = fakeHerdr.getCalls();
      const inputRpcMethods: string[] = [];
      let firstInputRpcAtMs: number | null = null;
      for (let i = mark.rpcCount; i < calls.length; i += 1) {
        const call = calls[i];
        if (call === undefined || !INPUT_RPC_METHODS.has(call.method)) continue;
        inputRpcMethods.push(call.method);
        if (firstInputRpcAtMs === null) {
          firstInputRpcAtMs = rpcTimestamps[i] ?? null;
        }
      }
      return {
        attachBytes: attachBuffer.toString("utf8"),
        attachHex: attachBuffer.toString("hex"),
        inputRpcMethods,
        inputPostPaths: matchedPosts.map((req) => req.path),
        inputPostBodyBytes: matchedPosts.map((req) => req.bodyBytes),
        firstAttachByteAtMs: chunks.find((chunk) => chunk.bytes.byteLength > 0)?.atMs ?? null,
        firstInputRpcAtMs,
        firstInputPostAtMs: matchedPosts[0]?.atMs ?? null,
      };
    },
  };
}

export async function expectConversationOpenOn(page: Page, ai: ReturnAi): Promise<Locator> {
  const view = page.getByTestId("conversation-view").filter({ visible: true });
  await expect
    .poll(() => view.getByRole("heading").allInnerTexts(), { timeout: 5_000 })
    .toContain(ai.name);
  return view;
}

async function openConversationFromList(device: BoardDevice, page: Page, ai: ReturnAi): Promise<Locator> {
  const visibleLists = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true });
  if ((await visibleLists.count()) === 0) {
    const backBtn = page.getByTestId("conversation-subpage-back").filter({ visible: true });
    if ((await backBtn.count()) > 0) await press(device, backBtn.first());
    await press(device, page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
    await page.getByTestId("mobile-drawer-content").waitFor({ state: "visible", timeout: 5_000 });
  }
  const scope = (await visibleLists.count()) > 0 ? visibleLists.first() : page.getByTestId("mobile-drawer-content");
  const row = scope.getByTestId(`agent-open-${ai.id}`).filter({ visible: true });
  if ((await row.count()) === 0) {
    await press(device, scope.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true }).first());
  }
  await press(device, scope.getByTestId(`agent-open-${ai.id}`).filter({ visible: true }).first());
  return expectConversationOpenOn(page, ai);
}

async function openSurfaceFromConversation(
  device: BoardDevice,
  page: Page,
  ai: ReturnAi,
  surface: ReturnSubSurface,
): Promise<void> {
  await expectConversationOpenOn(page, ai);
  await press(device, page.getByTestId("conversation-menu-trigger").filter({ visible: true }).first());
  if (surface === "terminal") {
    const item = page.getByTestId("conversation-menu-terminal");
    await item.waitFor({ state: "visible", timeout: 5_000 });
    await press(device, item);
    await page.getByTestId("terminal-screen-view").filter({ visible: true }).waitFor({ state: "visible", timeout: 5_000 });
    await expect
      .poll(() => page.getByTestId("terminal-live-screen").innerText(), { timeout: 5_000 })
      .toContain(`TERM_READY_${ai.address}`);
    return;
  }
  const sessionsItem = page.getByTestId("conversation-menu-sessions");
  await sessionsItem.waitFor({ state: "visible", timeout: 5_000 });
  await press(device, sessionsItem);
  await page.getByTestId("sessions-drawer").filter({ visible: true }).waitFor({ state: "visible", timeout: 5_000 });
  const oldRow = page.getByTestId(`session-item-${oldSessionIdOf(ai)}`).filter({ visible: true });
  await oldRow.waitFor({ state: "visible", timeout: 5_000 });
  if (surface === "session_list") return;
  await press(device, oldRow.first());
  await page.getByTestId("back-to-current-session-button").filter({ visible: true }).waitFor({ state: "visible", timeout: 5_000 });
}

export async function focusTerminalInputOnPage(device: BoardDevice, page: Page): Promise<void> {
  await press(device, page.getByTestId("terminal-live-screen"));
  await settleFrames(page);
  await expect
    .poll(
      async () =>
        z.boolean().parse(
          await page.evaluate(
            "document.activeElement !== null && document.activeElement.closest('[data-testid=\"terminal-input-proxy\"]') !== null",
          ),
        ),
      { timeout: 3_000 },
    )
    .toBe(true);
}

export async function withUncommittedImeComposition(
  page: Page,
  draft: string,
  run: () => Promise<void>,
): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", {
      text: draft,
      selectionStart: draft.length,
      selectionEnd: draft.length,
    });
    await settleFrames(page);
    await run();
  } finally {
    await cdp.detach();
  }
}

interface PostRecordingProxyHandle {
  readonly origin: string;
  readonly close: () => Promise<void>;
}

function safeDecodePathname(rawUrl: string, base?: string): string {
  let pathname: string;
  try {
    pathname = new URL(rawUrl, base).pathname;
  } catch (err: unknown) {
    if (!(err instanceof TypeError)) throw err;
    const queryOrHashIndex = rawUrl.search(/[?#]/u);
    pathname = queryOrHashIndex === -1 ? rawUrl : rawUrl.slice(0, queryOrHashIndex);
  }
  try {
    return decodeURIComponent(pathname);
  } catch (err: unknown) {
    if (err instanceof URIError) return pathname;
    throw err;
  }
}

function forwardWithPostRecording(
  req: IncomingMessage,
  res: ServerResponse,
  target: URL,
  agent: Agent,
  postRequests: TimestampedPostRequest[],
  aborters: Set<() => void>,
): void {
  const pathname = safeDecodePathname(req.url ?? "/", target.origin);
  const postRecord: TimestampedPostRequest | null =
    req.method === "POST"
      ? { atMs: monotonicWallMs(), path: pathname, bodyBytes: 0 }
      : null;
  if (postRecord !== null) {
    postRequests.push(postRecord);
  }
  const headers: IncomingMessage["headers"] = { ...req.headers, host: target.host };
  let activeUpstreamRes: IncomingMessage | null = null;
  const abortBoth = (): void => {
    aborters.delete(abortBoth);
    if (activeUpstreamRes !== null && !activeUpstreamRes.destroyed) {
      activeUpstreamRes.destroy();
    }
    if (!upstream.destroyed) upstream.destroy();
    if (!res.destroyed) res.destroy();
  };
  const upstream = httpRequest(
    {
      hostname: target.hostname,
      port: target.port,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers,
      agent,
    },
    (upstreamRes) => {
      activeUpstreamRes = upstreamRes;
      upstreamRes.once("error", abortBoth);
      upstreamRes.once("aborted", abortBoth);
      upstreamRes.once("close", () => {
        if (!upstreamRes.complete) {
          abortBoth();
        }
      });
      if (res.destroyed) {
        abortBoth();
        return;
      }
      const outHeaders: OutgoingHttpHeaders = { ...upstreamRes.headers };
      res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
      upstreamRes.pipe(res);
    },
  );
  aborters.add(abortBoth);
  res.once("error", abortBoth);
  res.once("close", () => {
    if (res.writableFinished) {
      aborters.delete(abortBoth);
      return;
    }
    abortBoth();
  });
  req.once("error", abortBoth);
  upstream.once("error", abortBoth);
  req.pipe(upstream);
  if (postRecord !== null) {
    req.on("data", (chunk: Buffer | string) => {
      postRecord.bodyBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
    });
  }
}

async function startPostRecordingProxy(
  targetBaseUrl: string,
  postRequests: TimestampedPostRequest[],
): Promise<PostRecordingProxyHandle> {
  const target = new URL(targetBaseUrl);
  const agent = new Agent({ keepAlive: false });
  const aborters = new Set<() => void>();
  const proxyServer: Server = createServer((req, res) => {
    forwardWithPostRecording(req, res, target, agent, postRequests, aborters);
  });
  proxyServer.listen({ port: 0, host: target.hostname });
  await once(proxyServer, "listening");
  const bound = proxyServer.address();
  if (bound === null || typeof bound === "string") {
    agent.destroy();
    throw new Error("post recording proxy did not bind");
  }
  const origin = `${target.protocol}//${target.hostname}:${String(bound.port)}`;
  return {
    origin,
    async close(): Promise<void> {
      for (const abortFn of [...aborters]) abortFn();
      agent.destroy();
      proxyServer.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        proxyServer.close(() => {
          resolveClose();
        });
      });
    },
  };
}

export async function withReturnBoard(
  options: ReturnSceneOptions,
  run: (board: ReturnBoardHandle, backend: ReturnAlertBackend) => Promise<void>,
): Promise<void> {
  const device = options.device ?? IPHONE;
  const root = mkdtempSync(join(tmpdir(), "orca-alert-return-"));
  const clock = createClock();
  const inbox = createPushInbox();
  const attachChunks = new Map<string, TimestampedAttachChunk[]>();
  const postRequests: TimestampedPostRequest[] = [];
  const rpcTimestamps: number[] = [];
  const locator = createMultiSessionLocator(root, options.ais);
  const dist = await resolvePrebuiltBoardDist();
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  let proxy: PostRecordingProxyHandle | null = null;
  try {
    fakeHerdr = await startFakeHerdrServer({
      framed: true,
      stripAttachMachinePrefix: true,
      terminals: buildTerminalSpecs(options.ais, clock.now().getTime()),
      initialAttachOutput: (terminalId) => `TERM_READY_${terminalId}\r\n`,
      onAttachInput: (terminalId, data) => {
        const list = attachChunks.get(terminalId) ?? [];
        list.push({ atMs: monotonicWallMs(), bytes: Buffer.from(data) });
        attachChunks.set(terminalId, list);
      },
      onProtocolStep: () => {
        if (fakeHerdr === null) return;
        const callCount = fakeHerdr.getCalls().length;
        const stepAtMs = monotonicWallMs();
        while (rpcTimestamps.length < callCount) {
          rpcTimestamps.push(stepAtMs);
        }
      },
    });
    const activeHerdr = fakeHerdr;
    const env = {
      ORCA_HOME: join(root, "orca-home"),
      ORCA_PORT: "0",
      ORCA_HC_BIN: activeHerdr.hcBin,
      HC_SESSION: "isolated-alert-return-1907",
      ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
      XDG_RUNTIME_DIR: join(root, "xdg-run"),
      XDG_DATA_HOME: join(root, "xdg-data"),
    };
    const { holdMs, mergeMs } = options.windows;
    const running = await bootWithDistCleanup(dist, (boardDistDir) =>
      bootWithBoardClock(
        (now) =>
          startServer({
            boardDistDir,
            now,
            configOptions: { env, homeDir: join(root, "home") },
            sessionLocator: locator,
            projectResolver: {
              resolveProject: () =>
                Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: options.projectName }),
              clearCache: () => undefined,
            },
            alerts: {
              pushFetch: inbox.fetch,
              presence: { activeWindowMs: 0 },
              privacy: { scanLines: () => Promise.resolve({ kind: "clean" }) },
              rules: {
                holdMs: { waiting: holdMs, new_reply: holdMs, error: holdMs },
                mergeWindowMs: mergeMs,
                workingResetMs: 1,
              },
            },
          }),
        clock.now,
      ),
    );
    server = running;
    proxy = await startPostRecordingProxy(running.baseUrl, postRequests);
    const activeProxy = proxy;
    seedStoredSessions(running, clock, root, options.ais);
    const pairedPhone = await pairNamedDevice(running, clock, "iPhone");
    const sub = await subscribeMobilePush(running, pairedPhone.token);
    const backend = createReturnBackendHandle({
      root,
      server: running,
      clock,
      fakeHerdr: activeHerdr,
      inbox,
      sub,
      phoneToken: pairedPhone.token,
      attachChunks,
      postRequests,
      rpcTimestamps,
    });
    await withBoardBrowserContext(device.context, async (context) => {
      context.setDefaultTimeout(8_000);
      const worker = bootPackedServiceWorker(dist.distDir, activeProxy.origin);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });
      const onBrowserPost = options.onBrowserPost;
      if (onBrowserPost !== undefined) {
        page.on("request", (req) => {
          if (req.method() !== "POST") return;
          const record = { receivedAtMs: monotonicWallMs(), path: safeDecodePathname(req.url()) };
          onBrowserPost(record, () => undefined);
        });
      }
      clock.advance(EXCHANGE_GAP_MS);
      await page.goto(`${activeProxy.origin}/#code=${encodeURIComponent(await mintBoardPairingCode(running))}`);
      await page
        .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
        .filter({ visible: true })
        .first()
        .waitFor({ state: "visible" });
      await run(
        {
          device,
          page,
          pageErrors,
          openConversation: (ai) => openConversationFromList(device, page, ai),
          openSurface: (ai, surface) => openSurfaceFromConversation(device, page, ai, surface),
          tapWhileOpen: async (payloadText) => {
            const outcome = await worker.deliverAndTap(payloadText, true);
            await postToOpenBoard(page, outcome.messages);
          },
        },
        backend,
      );
    });
  } finally {
    await proxy?.close();
    await server?.stop();
    await fakeHerdr?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

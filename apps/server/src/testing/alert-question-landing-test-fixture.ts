// 点提醒停在那道问题上（验收夹具）：真后台（startServer）+ 一台已订阅推送的手机，要看屏幕时再开真浏览器。
// - `withAlertBackend`：不开浏览器。手机订阅推送，后台把推送加密发到假推送服务，夹具解开成手机真会收到的载荷原文。
//   后台的钟是停着的，只在测试里拨，挂着的钩子问题不会因为机器慢而过期；提醒的稳住 / 合并窗照计时器走，长短由测试给。
//   对话记录是真文件，测试可以让「读记录」这一步出错或一直不回来。
// - `withPhoneBoard`：同一套后台上，iPhone 竖屏 390×844 触屏的真浏览器登录看板；点提醒走打包后的 service-worker.js。
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, ListQuestionsOutputSchema, SubscribePushOutputSchema, parseJson,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Page } from "playwright-core";
import { vi } from "vitest";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, mintBoardPairingCode, resolvePrebuiltBoardDist, withBoardBrowserContext, type ResolvedBoardDist,
} from "../board-browser-test-fixture.ts";
import { registerSeg5Question } from "../board-seg5-test-fixture.ts";
import { EXCHANGE_GAP_MS, api, statusAndCode, type TestClock } from "../device-pairing-test-fixture.ts";
import { pairNamedDevice } from "../device-revoke-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { REPO_PROJECT_ID, SceneCore, terminal } from "../service/board-activity-1124-test-fixture.ts";
import { bootPackedServiceWorker, postToOpenBoard, type PhoneAi } from "./alert-click-destination-test-fixture.ts";
import { createPushInbox, createSubscription, openPush, subscribeBody, type FakeSubscription, type PushInbox } from "./alerts-push-inbox-test-fixture.ts";
import { IPHONE, type ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";

/** 读这个 AI 的对话记录：读得到、报错、一直不回来。 */
type RecordReading = "readable" | "failing" | "stuck";
export type AskKind = "question" | "permission";

export interface AlertWindows {
  readonly holdMs: number;
  readonly mergeMs: number;
}

const WORKING: HerdrStatus = { state: "working", app: "claude-code", msg: "Reading files" };
const FIRST_PID = 62_001;

/** 停着的钟：只有测试拨它才走。 */
function createStoppedClock(): TestClock {
  let current = Date.now();
  return {
    now: () => new Date(current),
    advance: (ms) => { current += ms; },
    offsetIso: (ms) => new Date(current + ms).toISOString(),
  };
}

/** 每个 AI 一份真的对话记录文件；读内容（`readRange`）这一步能装坏，后台报状态时看文件新旧那一步不受影响。 */
class ConversationRecords {
  readonly locator: SessionLocatorPort;
  readonly fileReader: FileSliceReaderPort;
  private readonly readings = new Map<string, RecordReading>();
  private readonly release: Array<() => void> = [];
  private readonly root: string;

  constructor(root: string, ais: readonly PhoneAi[]) {
    this.root = root;
    for (const ai of ais) this.append(ai, ai.conversation);
    const files = createLocalFileSliceReader();
    this.fileReader = {
      ...files,
      readRange: async (filePath, offsetBytes, maxBytes) => {
        const reading = this.readings.get(filePath) ?? "readable";
        if (reading === "stuck") await new Promise<void>((resolve) => { this.release.push(resolve); });
        if (reading !== "readable") throw new Error("reading the conversation record failed");
        return files.readRange(filePath, offsetBytes, maxBytes);
      },
    };
    this.locator = {
      locate: (target) => {
        const ai = ais[(target.rootPid ?? 0) - FIRST_PID];
        if (ai === undefined) return Promise.resolve({ kind: "empty" });
        const sessionId = ConversationSessionIdSchema.parse(`sess-${ai.address}`);
        return Promise.resolve({ kind: "located", session: { provider: "claude_code", sessionId, filePath: this.fileOf(ai), fullFilePath: null, fileExists: true } });
      },
    };
  }

  append(ai: PhoneAi, records: readonly ClaudeRecord[]): void {
    appendFileSync(this.fileOf(ai), records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
  }

  setReading(ai: PhoneAi, reading: RecordReading): void {
    this.readings.set(this.fileOf(ai), reading);
  }

  /** 收场：放掉还卡着的读，好让后台停得下来。 */
  releaseStuck(): void {
    for (const done of this.release.splice(0)) done();
  }

  private fileOf(ai: PhoneAi): string {
    return join(this.root, `sess-${ai.address}.jsonl`);
  }
}

export interface AlertBackend {
  readonly server: RunningServer;
  readonly clock: TestClock;
  readonly records: ConversationRecords;
  /** 手机到现在为止收到的提醒载荷原文，先到的在前。 */
  readonly received: () => readonly string[];
  /** 等手机收到第 `count` 条提醒（真时间），返回这一条的载荷原文。 */
  readonly waitForAlert: (count: number) => Promise<string>;
  /** 这个 AI 用钩子登记一道问题，返回问题号；状态不动。 */
  readonly registerQuestion: (ai: PhoneAi, question: unknown) => Promise<string>;
  /** 这个 AI 停下来等交办人（要回答 / 要批准）。 */
  readonly block: (ai: PhoneAi, kind: AskKind) => Promise<void>;
  /** 这个 AI 接着干活。 */
  readonly resume: (ai: PhoneAi) => Promise<void>;
  /** 后台现在列得出的待答问题，早问的在前。会让后台重新认一遍，测「没人拉过」时只能在收到提醒以后调。 */
  readonly listQuestions: () => Promise<readonly PendingQuestion[]>;
  /** 从手机上答这道问题，返回状态码和错误码（答成了是 200）。 */
  readonly answer: (questionId: string, answer: unknown) => Promise<{ readonly status: number; readonly code: string }>;
}

function createBackendHandle(params: {
  readonly server: RunningServer; readonly clock: TestClock; readonly records: ConversationRecords; readonly core: SceneCore;
  readonly inbox: PushInbox; readonly sub: FakeSubscription; readonly phoneToken: string;
}): AlertBackend {
  const { server, clock, records, core, inbox, sub, phoneToken } = params;
  const received = (): readonly string[] => inbox.to(sub.endpoint).map((push) => openPush(push, sub).plaintext);
  return {
    server, clock, records, received,
    waitForAlert: (count) => vi.waitFor(() => {
      const payload = received()[count - 1];
      if (payload === undefined) throw new Error("the backend has not pushed this alert to the phone yet");
      return payload;
    }, { timeout: 5_000, interval: 25 }),
    registerQuestion: (ai, question) => {
      const agentId = AgentIdSchema.parse(ai.id);
      const hook = server.authService.issueCredential(
        { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300, { origin: "restricted_hook", boundAgentId: agentId },
      );
      return registerSeg5Question(server, hook.token, question);
    },
    block: (ai, kind) => core.setStatus(ai.address, { state: "blocked", app: "claude-code", kind, msg: "Waiting for the owner" }, clock.now().getTime()),
    resume: (ai) => core.setStatus(ai.address, WORKING, clock.now().getTime()),
    listQuestions: async () => {
      const res = await api(server, "GET", "/questions", { token: phoneToken });
      if (res.status !== 200) throw new Error(`listing questions failed (${String(res.status)}): ${res.text}`);
      return parseJson(res.text, ListQuestionsOutputSchema).questions;
    },
    answer: async (questionId, answer) => {
      const res = await api(server, "POST", `/questions/${encodeURIComponent(questionId)}/answer`, { token: phoneToken, body: { answer } });
      return res.status === 200 ? { status: 200, code: "" } : statusAndCode(res);
    },
  };
}

async function subscribePhone(server: RunningServer, token: string): Promise<FakeSubscription> {
  const sub = createSubscription("web.push.apple.com", "phone");
  const res = await api(server, "POST", "/alerts/push/subscribe", { token, body: subscribeBody(sub, "mobile") });
  if (res.status !== 200) throw new Error(`subscribing the phone failed (${String(res.status)}): ${res.text}`);
  parseJson(res.text, SubscribePushOutputSchema);
  return sub;
}

export interface AlertSceneOptions {
  readonly projectName: string;
  /** 开始时都在干活。 */
  readonly ais: readonly PhoneAi[];
  readonly windows: AlertWindows;
}

function bootBackend(options: AlertSceneOptions, dist: ResolvedBoardDist | null, parts: {
  readonly root: string; readonly clock: TestClock; readonly core: SceneCore; readonly inbox: PushInbox; readonly records: ConversationRecords;
}): Promise<RunningServer> {
  const { root, clock, core, inbox, records } = parts;
  // 指到不存在的程序：后台查网址时绝不碰跑测试这台机器上真的 Tailscale。
  const env = {
    ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
    XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"),
  };
  const { holdMs, mergeMs } = options.windows;
  const boot = (boardDistDir: string): Promise<RunningServer> => bootWithBoardClock((now) => startServer({
    boardDistDir, now, configOptions: { env, homeDir: join(root, "home") }, herdrClient: core.client, herdrDispatch: core.base.dispatch,
    sessionLocator: records.locator, localFileReader: records.fileReader,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: options.projectName }),
      clearCache: () => undefined,
    },
    alerts: {
      // 交办人正看着看板时后台不推手机；抑制窗是 0，等于他已经放下手机（页面还开着）。
      pushFetch: inbox.fetch, presence: { activeWindowMs: 0 }, privacy: { scanLines: () => Promise.resolve({ kind: "clean" }) },
      rules: { holdMs: { waiting: holdMs, new_reply: holdMs, error: holdMs }, mergeWindowMs: mergeMs, workingResetMs: 1 },
    },
  }), clock.now);
  return dist === null ? boot("") : bootWithDistCleanup(dist, boot);
}

async function runWithBackend(options: AlertSceneOptions, dist: ResolvedBoardDist | null, run: (backend: AlertBackend) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "orca-alert-landing-"));
  const clock = createStoppedClock();
  const inbox = createPushInbox();
  const records = new ConversationRecords(root, options.ais);
  const core = new SceneCore(options.ais.map((ai, index) => {
    const pid = FIRST_PID + index;
    const cwd = `/work/social-factory-${ai.address}`;
    return terminal(ai.address, { name: ai.name, cwd, pid, foreground: { pid, name: "claude", argv: ["claude"], cwd }, status: WORKING, status_ms: clock.now().getTime() - 60_000 });
  }));
  let server: RunningServer | null = null;
  try {
    server = await bootBackend(options, dist, { root, clock, core, inbox, records });
    const phone = await pairNamedDevice(server, clock, "iPhone");
    const sub = await subscribePhone(server, phone.token);
    await run(createBackendHandle({ server, clock, records, core, inbox, sub, phoneToken: phone.token }));
  } finally {
    records.releaseStuck();
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

/** 起一套后台和一台已订阅推送的手机，不开浏览器。结束后全部收掉。 */
export function withAlertBackend(options: AlertSceneOptions, run: (backend: AlertBackend) => Promise<void>): Promise<void> {
  return runWithBackend(options, null, run);
}

export interface PhoneBoard {
  /** 手机上现在开着的看板（已登录，停在首页）。 */
  readonly page: Page;
  /** 看板开着时点这条提醒：站内跳转消息送到 `page`。 */
  readonly tapWhileOpen: (payloadText: string) => Promise<void>;
  /** 看板没开着时点这条提醒：关掉 `page`，系统新开一个网页，返回它（问题清单已经拉回来）。 */
  readonly tapWhileClosed: (payloadText: string) => Promise<Page>;
}

/** 起一套后台，并在 iPhone 竖屏的真浏览器里登录看板。结束后全部收掉。 */
export async function withPhoneBoard(options: AlertSceneOptions, run: (phone: PhoneBoard, backend: AlertBackend) => Promise<void>): Promise<void> {
  const dist = await resolvePrebuiltBoardDist();
  await runWithBackend(options, dist, (backend) => withBoardBrowserContext(IPHONE.context, async (context) => {
    context.setDefaultTimeout(8_000);
    const { server, clock } = backend;
    const worker = bootPackedServiceWorker(dist.distDir, server.baseUrl);
    const page = await context.newPage();
    clock.advance(EXCHANGE_GAP_MS);
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.getByTestId("project-list").filter({ visible: true }).waitFor({ state: "visible" });
    await run({
      page,
      tapWhileOpen: async (payloadText) => { await postToOpenBoard(page, (await worker.deliverAndTap(payloadText, true)).messages); },
      tapWhileClosed: async (payloadText) => {
        await page.close();
        const [url] = (await worker.deliverAndTap(payloadText, false)).opened;
        if (url === undefined) throw new Error("tapping the alert opened no page");
        const opened = await context.newPage();
        const listed = opened.waitForResponse((res) => new URL(res.url()).pathname === "/api/questions" && res.ok());
        await opened.goto(new URL(url, server.baseUrl).href);
        await listed;
        return opened;
      },
    }, backend);
  }));
}

// #1157 验收夹具（方案 A）：真后台（startServer，提醒稳住 / 合并窗用毫秒级）+ 预打包看板 + 共享浏览器。
// herdr-core 用 #1124 的内存假核心 SceneCore；5 个 Claude AI 都在项目「orca-board」下：
//   viewed 是交办人正开着对话的那个（对话内容由测试文件给），w1–w3 会进入「等你回答」，e1 会进入「出错」；AI 名字也由测试文件给。
// fire(key) 让那个 AI 进入它的状态，并在看板 SSE 流里等到后台发出这个 AI 的新状态（agent_upserted），一个一个来。
// 打开方式：桌面 1280×800 鼠标；iPhone 竖屏 390×844、hasTouch、isMobile，全程手指 .tap()（iphone-pitfalls.md 第 7 条）；
// 系统配色深 / 浅两种（colorScheme）。页面只按看得见的东西读（见 board-page-alert-summary-1157-page-test-fixture.ts）。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentUpsertedEventSchema, ConversationSessionIdSchema, type AgentStatus, type ProjectSummary } from "@orca-board/contract";
import type { BrowserContextOptions, Locator, Page } from "playwright-core";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { PushFetchFn } from "../adapters/web-push-http.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, mintBoardPairingCode, resolvePrebuiltBoardDist, withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { REPO_PROJECT_ID, SceneCore, terminal } from "../service/board-activity-1124-test-fixture.ts";
import { waitForEvent } from "./alerts-1032-test-fixture.ts";
import type { ClaudeRecord } from "./board-wide-layout-scrollbar-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

const PROJECT_NAME = "orca-board";

const AIS = {
  viewed: { address: "t1", id: "m1:t1" },
  w1: { address: "t2", id: "m1:t2" },
  w2: { address: "t3", id: "m1:t3" },
  w3: { address: "t4", id: "m1:t4" },
  e1: { address: "t5", id: "m1:t5" },
} as const;
type AiKey = keyof typeof AIS;
const AI_KEYS: readonly AiKey[] = ["viewed", "w1", "w2", "w3", "e1"];
export type SceneNames = Readonly<Record<AiKey, string>>;

const QUESTION: HerdrStatus = { state: "blocked", app: "claude-code", kind: "question", msg: "Which branch should I rebase onto?" };
const FIRE_STATUS: Readonly<Record<AiKey, { readonly herdr: HerdrStatus; readonly board: AgentStatus }>> = {
  viewed: { herdr: QUESTION, board: "waiting" },
  w1: { herdr: QUESTION, board: "waiting" },
  w2: { herdr: QUESTION, board: "waiting" },
  w3: { herdr: QUESTION, board: "waiting" },
  e1: { herdr: { state: "error", app: "claude-code", msg: "Tests failed in apps/board" }, board: "error" },
};

export interface SummaryDevice {
  readonly touch: boolean;
  readonly context: BrowserContextOptions;
}

export const DESKTOP: SummaryDevice = { touch: false, context: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "zh-CN" } };
export const IPHONE: SummaryDevice = {
  touch: true, context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, locale: "zh-CN" },
};
export type ColorScheme = "dark" | "light";

const SESSION_ID = "sess-summary-1157";
const FAST_RULES = { holdMs: { waiting: 40, new_reply: 25, error: 25 }, mergeWindowMs: 50, workingResetMs: 1 } as const;
const NO_PUSH: PushFetchFn = () => Promise.reject(new Error("#1157 scene has no push subscriptions; web push must not be sent"));
const RESOLVER = {
  resolveProject: (): Promise<ProjectSummary> => Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: PROJECT_NAME }),
  lookupRemoteRepo: (): Promise<string> => Promise.resolve("github.com/acme/orca-board"),
  clearCache: (): void => undefined,
};

function sceneTerminals(names: SceneNames): HerdrTerminal[] {
  const working: HerdrStatus = { state: "working", app: "claude-code", msg: "Reading files" };
  return AI_KEYS.map((key, index) => {
    const pid = key === "viewed" ? process.pid : 7_100 + index;
    const cwd = `/work/orca-board-${key}`;
    return terminal(AIS[key].address, {
      name: names[key], cwd, pid, foreground: { pid, name: "claude", argv: ["claude"], cwd }, status: working, status_ms: Date.now() - 60_000,
    });
  });
}

function locatorFor(convFile: string): SessionLocatorPort {
  const session = { provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse(SESSION_ID), filePath: convFile, fullFilePath: null, fileExists: true };
  return { locate: (target) => Promise.resolve(target.rootPid === process.pid ? { kind: "located", session } : { kind: "empty" }) };
}

export interface SummaryBoard {
  readonly page: Page;
  readonly device: SummaryDevice;
  /** 让 `key` 这个 AI 进入它的状态（viewed / w1–w3：等你回答；e1：出错），等到后台把新状态推给看板。 */
  readonly fire: (key: AiKey) => Promise<void>;
  /** 鼠标设备用 click，触屏设备用手指 tap。 */
  readonly press: (target: Locator) => Promise<void>;
}

interface Scene {
  readonly server: RunningServer;
  readonly core: SceneCore;
  readonly stream: BoardStream;
  readonly close: () => Promise<void>;
}

async function bootScene(names: SceneNames, conversation: readonly ClaudeRecord[]): Promise<Scene> {
  const root = mkdtempSync(join(tmpdir(), "orca-summary-1157-"));
  const convFile = join(root, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, `${conversation.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  const core = new SceneCore(sceneTerminals(names));
  const env = { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") };
  let server: RunningServer | null = null;
  try {
    const dist = await resolvePrebuiltBoardDist();
    server = await bootWithDistCleanup(dist, (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, configOptions: { env, homeDir: join(root, "home") }, herdrClient: core.client, herdrDispatch: core.base.dispatch,
      projectResolver: RESOLVER, sessionLocator: locatorFor(convFile), alerts: { pushFetch: NO_PUSH, rules: FAST_RULES },
    })));
    const stream = await BoardStream.open(server, null);
    const live = server;
    return { server: live, core, stream, close: async () => { stream.close(); await live.stop(); rmSync(root, { recursive: true, force: true }); } };
  } catch (err: unknown) {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

async function fireStatus(scene: Scene, key: AiKey): Promise<void> {
  const from = scene.stream.frames.length;
  const { herdr, board } = FIRE_STATUS[key];
  await scene.core.setStatus(AIS[key].address, herdr, Date.now());
  await waitForEvent(scene.stream, from, AgentUpsertedEventSchema, (e) => e.agent.id === AIS[key].id && e.agent.status === board, `agent_upserted ${AIS[key].id} → ${board}`);
}

const PROJECT_TOGGLES = '[data-testid^="project-row-"] [aria-expanded="false"]';

/** 登录看板，在项目列表里点开（手机上轻触）viewed 那个 AI，等它对话里的 `lastText` 显示出来。 */
async function openViewedConversation(page: Page, server: RunningServer, press: (target: Locator) => Promise<void>, lastText: string): Promise<void> {
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.locator('[data-testid^="project-row-"]').first().waitFor({ state: "visible", timeout: 8_000 });
  for (let round = 0; round < 4 && (await list.locator(PROJECT_TOGGLES).count()) > 0; round += 1) {
    await press(list.locator(PROJECT_TOGGLES).first());
  }
  await press(list.getByTestId(`agent-open-${AIS.viewed.id}`).filter({ visible: true }).first());
  await page.getByTestId("conversation-view").getByText(lastText).first().waitFor({ state: "visible", timeout: 8_000 });
}

export interface SummaryBoardOptions {
  readonly device: SummaryDevice;
  readonly scheme: ColorScheme;
  readonly names: SceneNames;
  /** viewed 那个 AI 的对话记录；打开对话后等 `lastText` 显示出来再交给测试。 */
  readonly conversation: readonly ClaudeRecord[];
  readonly lastText: string;
}

/** 每个测试一套新后台 + 新浏览器上下文（`device`、系统配色 `scheme`），viewed 的对话已打开；body 结束后全部收掉。 */
export async function withSummaryBoard(options: SummaryBoardOptions, body: (board: SummaryBoard) => Promise<void>): Promise<void> {
  const { device, scheme, names } = options;
  const scene = await bootScene(names, options.conversation);
  try {
    await withBoardBrowserContext({ ...device.context, colorScheme: scheme }, async (context) => {
      const page = await context.newPage();
      const press = (target: Locator): Promise<void> => (device.touch ? target.tap() : target.click());
      await openViewedConversation(page, scene.server, press, options.lastText);
      if (!device.touch) await page.mouse.move(0, 0);
      await body({ page, device, press, fire: (key) => fireStatus(scene, key) });
    });
  } finally {
    await scene.close();
  }
}

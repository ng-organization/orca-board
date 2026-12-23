// 对话页头（模型、上下文圆圈、账号额度）页面测试的夹具：真后台 + 预打包看板 + 进程内假 herdr-core，共享浏览器。
// - 终端的 app / argv / 标签 / 名字 / 对话记录由测试给，一律在「处理中」；看板编号是 m1:<地址>。每个终端一个工作目录（同一个 git 仓库下的
//   子目录），会话定位按 cwd 指到它自己的对话记录；模型、强度、上下文用量由后台从记录与标签算，不在浏览器里伪造。
// - 每个 Claude Code 终端配一棵真进程树，machine.exec 里只有 ps 真在本机跑：report 放好对话自报额度的转存与 by-pid 索引，
//   后台按进程树对上它，看板真打 GET /quota/agents/{agentId}。只有写进窗口 book 的 AI（agy 账号额度）由浏览器回测试给的数据。
// - 后台的钟 = 真实时间 + 可拨偏移；open 时给 clock: true 就在页面装 Playwright 时钟，advance 把后台和这个窗口一起往前拨。
// - tailscale 换成一个只会失败的假命令，后台碰不到本机真的 Tailscale。
// - press 在触屏窗口用 tap（手指），电脑用鼠标 click。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, ConversationSessionIdSchema, GetAgentQuotaOutputSchema, type GetAgentQuotaOutput, type QuotaWindow } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { afterAll, beforeAll } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { HerdrTerminal } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { conversationHeaderMenuTrigger, openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { apiGet, appendRecord, cleanupTelemetry, createFakeCore, isolatedConfig, spawnProcessTree, type JsonRecord } from "./conversation-header-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { buildReport, placePidIndex, placeReport, type ReportSpec } from "./session-self-reported-quota-test-fixture.ts";

export type HeaderLocale = "zh-CN" | "en";

export interface HeaderViewport {
  readonly width: number;
  readonly height: number;
  readonly touch: boolean;
}

export const DESKTOP: HeaderViewport = { width: 1280, height: 800, touch: false };
export const PHONE: HeaderViewport = { width: 390, height: 844, touch: true };
export const IPHONE_375: HeaderViewport = { width: 375, height: 812, touch: true };

export interface HeaderAgent {
  readonly address: string;
  /** 看板上的 AI 名字（页头标题）。 */
  readonly name: string;
  readonly app: "claude-code" | "agy";
  readonly labels?: Readonly<Record<string, string>>;
}

export interface HeaderTerminal extends HeaderAgent {
  readonly records: readonly JsonRecord[];
}

const T0_MS = Date.now() - 150_000;

/** 一条 Claude Code 真回复：正文 text、message.model、顶层 effort；message.usage 三项输入之和 = usedTokens。 */
export function claudeReply(second: number, model: string, usedTokens: number, text: string, effort?: string): JsonRecord {
  const usage = { input_tokens: 1_000, cache_creation_input_tokens: 9_000, cache_read_input_tokens: usedTokens - 10_000, output_tokens: 321 };
  return {
    type: "assistant", timestamp: new Date(T0_MS + second * 1_000).toISOString(), ...(effort !== undefined ? { effort } : {}),
    message: { model, role: "assistant", type: "message", content: [{ type: "text", text }], usage },
  };
}

// ───────── 终端 ─────────
export interface HeaderSeat {
  readonly spec: HeaderAgent;
  readonly cwd: string;
  readonly terminalPid: number;
  /** 终端里真正在跑的 AI 进程（by-pid 索引按它写）。 */
  readonly aiPid: number;
}

interface TalkSeat extends HeaderSeat {
  /** 这个 AI 的对话记录。 */
  readonly file: string;
}

/** 在 root 下起一个空 git 仓库，各终端的工作目录都放在里面。 */
export function initRepo(root: string): string {
  const repo = join(root, "header-repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  return repo;
}

async function placeSeat(root: string, repo: string, spec: HeaderTerminal): Promise<TalkSeat> {
  const cwd = join(repo, spec.address);
  mkdirSync(cwd, { recursive: true });
  const file = join(root, `${spec.address}.jsonl`);
  writeFileSync(file, spec.records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
  if (spec.app === "agy") return { spec, cwd, file, terminalPid: process.pid, aiPid: process.pid };
  const tree = await spawnProcessTree();
  return { spec, cwd, file, terminalPid: tree.rootPid, aiPid: tree.leafPid };
}

function seatTerminal(seat: HeaderSeat, createdMs: number): HerdrTerminal {
  const { spec, cwd } = seat;
  const command = spec.app === "agy" ? "agy" : "claude";
  return {
    address: spec.address, name: spec.name, parent: null, labels: { ...spec.labels }, argv: [command], cwd, state: "live", created_ms: createdMs,
    title: "", turn: 1, reported: true, pid: seat.terminalPid, status: { state: "working", app: spec.app }, status_ms: createdMs,
    foreground: { pid: seat.aiPid, name: command, argv: [command], cwd },
  };
}

const sessionOf = (address: string): string => `sess-header-${address}`;

function locatorOf(seats: readonly TalkSeat[]): SessionLocatorPort {
  return {
    locate: (target) => {
      const seat = seats.find((s) => s.cwd === target.cwd);
      if (seat === undefined) return Promise.resolve({ kind: "empty" });
      const sessionId = ConversationSessionIdSchema.parse(sessionOf(seat.spec.address));
      return Promise.resolve({ kind: "located", session: { provider: target.provider, sessionId, filePath: seat.file, fullFilePath: null, fileExists: true } });
    },
  };
}

export function seatAt<S extends HeaderSeat>(seats: readonly S[], address: string): S {
  const seat = seats.find((s) => s.spec.address === address);
  if (seat === undefined) throw new Error(`no header terminal at ${address}`);
  return seat;
}

// ───────── agy 账号额度（浏览器里回） ─────────
/** 地址 → 这个 AI 的额度回包（每次请求时现算，重置时间跟着当前时间走）。 */
type QuotaBook = Readonly<Record<string, () => GetAgentQuotaOutput>>;

const measured = (usedPct: number, resetInMinutes: number): QuotaWindow =>
  ({ status: "measured", usedPct, resetsAt: new Date(Date.now() + resetInMinutes * 60_000).toISOString() });

/** agy 认出 7 号账号、第三方模型池：5 小时窗口 2 小时后重置，7 天窗口 3 天后重置。 */
export function agyAccountQuota(address: string, fiveHourPct: number, sevenDayPct: number): GetAgentQuotaOutput {
  const now = new Date().toISOString();
  return GetAgentQuotaOutputSchema.parse({
    agentId: `m1:${address}`, provider: "agy", status: "matched", unavailableReason: null, accountId: "7", slotNumber: 7, shortName: "agy-pro-07",
    poolKey: "third_party", fiveHour: measured(fiveHourPct, 120), sevenDay: measured(sevenDayPct, 3 * 24 * 60),
    hasHighUsage: Math.max(fiveHourPct, sevenDayPct) >= 80, dataUpdatedAt: now, fetchedAt: now, stale: false,
  });
}

// ───────── 浏览器窗口 ─────────
export interface HeaderWindow {
  readonly page: Page;
  readonly header: Locator;
  readonly meta: Locator;
  /** 页头里的常驻上下文圆圈按钮（小红点画在它旁边）。 */
  readonly trigger: Locator;
  /**
   * 还是这个圆圈按钮，但找的时候不跳过读屏隐藏的元素：手机底部抽屉是 modal，开着时页头被加上 aria-hidden，getByRole 默认就找不到了。
   * 只用来量，不用来点；不取 first，页头里同名按钮不止一个就直接报错。
   */
  readonly triggerBehindSheet: Locator;
  /** 页头「⋯」菜单按钮。 */
  readonly menu: Locator;
  /** 点圆圈弹出的「模型与用量」详情（电脑 Popover / 手机底部抽屉）。 */
  readonly sheet: Locator;
  readonly press: (target: Locator) => Promise<void>;
  /** 打开某个地址的 AI 的对话页，等页头换成它的名字、看板第一次问完它的额度。 */
  readonly openAgent: (address: string) => Promise<void>;
  /** 到目前为止这个窗口问了某个 AI 几次额度。 */
  readonly quotaAsks: (address: string) => number;
  /** 之后的额度请求一律按断网失败。 */
  readonly cutQuota: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface WindowOptions {
  readonly clock?: boolean;
  readonly book?: QuotaBook;
}

const QUOTA_AGENT_RE = new RegExp(`^${API_PREFIX}/quota/agents/([^/]+)$`, "u");

function quotaAddress(url: string): string | null {
  const id = QUOTA_AGENT_RE.exec(new URL(url).pathname)?.[1];
  return id === undefined ? null : decodeURIComponent(id).replace(/^m1:/u, "");
}

/** 开新页面、按需装 Playwright 时钟、用配对码登进看板，等侧栏项目列表出来。 */
async function pairedPage(server: RunningServer, context: BrowserContext, clock: boolean): Promise<Page> {
  const page = await context.newPage();
  if (clock) await page.clock.install();
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true });
  await list.first().waitFor({ state: "visible", timeout: 8_000 });
  return page;
}

interface Live {
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
  readonly seats: readonly HeaderSeat[];
}

async function openWindow(live: Live, vp: HeaderViewport, locale: HeaderLocale, options: WindowOptions): Promise<HeaderWindow> {
  const context = await live.contexts.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch, locale, timezoneId: "Asia/Shanghai" });
  context.setDefaultTimeout(6_000);
  const asks = new Map<string, number>();
  context.on("request", (request) => {
    const address = quotaAddress(request.url());
    if (address !== null) asks.set(address, (asks.get(address) ?? 0) + 1);
  });
  for (const [address, reply] of Object.entries(options.book ?? {})) {
    await context.route((url) => quotaAddress(url.href) === address, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reply()) }));
  }
  const page = await pairedPage(live.server, context, options.clock === true);
  const header = page.getByTestId("conversation-view").locator("header").first();
  // 圆圈各种状态的读屏名都含这几个字（按名字找不分大小写）。
  const trigger = t(locale, "conversation.detail_context");
  return {
    page, header, meta: header.getByTestId("conversation-header-meta").first(),
    trigger: header.getByRole("button", { name: trigger }).first(),
    triggerBehindSheet: header.getByRole("button", { name: trigger, includeHidden: true }),
    menu: conversationHeaderMenuTrigger(page),
    sheet: page.getByRole("dialog").filter({ hasText: t(locale, "conversation.context_sheet_title") }).first(),
    press: (target) => (vp.touch ? target.tap() : target.click()),
    openAgent: async (address) => {
      const { spec } = seatAt(live.seats, address);
      const answered = page.waitForResponse((res) => quotaAddress(res.url()) === address && res.status() === 200, { timeout: 8_000 });
      await Promise.all([answered, openAgentConversation(page, `m1:${address}`)]);
      await header.locator("h2").filter({ hasText: spec.name }).waitFor({ state: "visible" });
      if (!vp.touch) await page.mouse.move(vp.width - 1, vp.height - 1);
    },
    quotaAsks: (address) => asks.get(address) ?? 0,
    cutQuota: () => context.route((url) => quotaAddress(url.href) !== null, (route) => route.abort("internetdisconnected")).then(() => undefined),
    close: () => context.close(),
  };
}

// ───────── 起后台 ─────────
export interface HeaderServerSetup {
  readonly seats: readonly HeaderSeat[];
  readonly configOptions: ReturnType<typeof isolatedConfig>;
  readonly claudeHomeDir: string;
  /** 不给就用后台真的会话定位。 */
  readonly sessionLocator?: SessionLocatorPort;
}

export interface HeaderServer {
  readonly server: RunningServer;
  readonly open: (vp: HeaderViewport, locale: HeaderLocale, options?: WindowOptions) => Promise<HeaderWindow>;
  /** 后台的钟与这个窗口的浏览器钟（须 open 时带 clock: true）一起往前拨。 */
  readonly advance: (win: HeaderWindow, ms: number) => Promise<void>;
  /** 后台的钟现在比真实时间快多少毫秒。 */
  readonly skewMs: () => number;
  readonly close: () => Promise<void>;
}

/** 按给定的终端起后台（预打包看板）和共享浏览器。 */
export async function startHeaderServer(setup: HeaderServerSetup): Promise<HeaderServer> {
  const { seats, ...options } = setup;
  let skewMs = 0;
  const createdMs = Date.now() - 10 * 60_000;
  const herdrClient = createFakeCore(seats.map((seat, index) => seatTerminal(seat, createdMs + index * 1_000)));
  const browser = await getSharedBoardBrowser();
  const server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
    boardDistDir, now, herdrClient, ...options,
  }), () => new Date(Date.now() + skewMs)));
  const live: Live = { server, contexts: createScopedBoardContexts(browser), seats };
  return {
    server,
    open: (vp, locale, windowOptions = {}) => openWindow(live, vp, locale, windowOptions),
    advance: async (win, ms) => {
      skewMs += ms;
      await win.page.clock.fastForward(ms);
    },
    skewMs: () => skewMs,
    close: async () => {
      try {
        await live.contexts.closeAll();
      } finally {
        await server.stop();
      }
    },
  };
}

interface Closable { readonly close: () => Promise<void> }

/** 在一个临时根目录里起；起到一半失败、或之后 close，都会杀掉登记过的进程并删掉这个目录。 */
async function startInTempRoot<B extends Closable>(start: (root: string) => Promise<B>): Promise<{ readonly board: B; readonly close: () => Promise<void> }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-header-page-")));
  const clean = async (): Promise<void> => {
    await cleanupTelemetry();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const board = await start(root);
    return {
      board,
      close: async () => {
        try {
          await board.close();
        } finally {
          await clean();
        }
      },
    };
  } catch (err: unknown) {
    await clean();
    throw err;
  }
}

/** 登记本文件的起后台与收尾：整份测试共用一个后台，用返回的函数取它，再用 open 开窗口。 */
export function useSharedBoard<B extends Closable>(start: (root: string) => Promise<B>): () => B {
  let starting: ReturnType<typeof startInTempRoot<B>> | null = null;
  let board: B | null = null;
  beforeAll(async () => {
    starting = startInTempRoot(start);
    ({ board } = await starting);
  });
  afterAll(async () => {
    // beforeAll 超时的时候后台还在起：先杀已经登记的进程，等它落定，再把后来起的收掉。
    await cleanupTelemetry();
    const [started] = await Promise.allSettled(starting === null ? [] : [starting]);
    if (started?.status === "fulfilled") await started.value.close();
  });
  return () => {
    if (board === null) throw new Error("header board was not started");
    return board;
  };
}

// ───────── 对话记录与自报额度都由测试放的看板 ─────────
export interface HeaderBoard extends Pick<HeaderServer, "open" | "advance" | "close"> {
  /** 按后台现在的钟放（或改写）这个 AI 的对话自报额度，并让它终端里 Claude 进程的 by-pid 索引指向这份转存。 */
  readonly report: (address: string, spec: ReportSpec) => Promise<void>;
  /** 往这个 AI 的对话记录末尾追加一行（像 Claude Code 边跑边写那样）。 */
  readonly append: (address: string, record: JsonRecord) => void;
}

const ServerTimeSchema = z.object({ serverTime: z.string() });

async function startHeaderBoard(root: string, terminals: readonly HeaderTerminal[]): Promise<HeaderBoard> {
  const repo = initRepo(root);
  const seats = await Promise.all(terminals.map((spec) => placeSeat(root, repo, spec)));
  const started = await startHeaderServer({
    seats, sessionLocator: locatorOf(seats), claudeHomeDir: join(root, "claude-home"), configOptions: isolatedConfig(root),
  });
  const { stateDir } = started.server.config.paths;
  return {
    open: started.open, advance: started.advance, close: started.close,
    report: async (address, spec) => {
      const nowMs = Date.parse(ServerTimeSchema.parse((await apiGet(started.server, "/agents")).body).serverTime);
      placeReport(stateDir, buildReport(sessionOf(address), spec, nowMs));
      placePidIndex(stateDir, seatAt(seats, address).aiPid, sessionOf(address), nowMs);
    },
    append: (address, record) => { appendRecord(seatAt(seats, address).file, record); },
  };
}

export function useHeaderBoard(terminals: readonly HeaderTerminal[]): () => HeaderBoard {
  return useSharedBoard((root) => startHeaderBoard(root, terminals));
}

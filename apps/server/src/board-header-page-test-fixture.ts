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
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrTerminal, RemoteExecParams } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { conversationHeaderMenuTrigger, openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { apiGet, appendRecord, cleanupTelemetry, spawnProcessTree, type JsonRecord } from "./conversation-header-test-fixture.ts";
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

export interface HeaderTerminal {
  readonly address: string;
  /** 看板上的 AI 名字（页头标题）。 */
  readonly name: string;
  readonly app: "claude-code" | "agy";
  readonly labels?: Readonly<Record<string, string>>;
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

// ───────── 终端与假 herdr-core ─────────
interface Seat {
  readonly spec: HeaderTerminal;
  readonly cwd: string;
  readonly file: string;
  readonly terminalPid: number;
  /** 终端里真正在跑的 AI 进程（by-pid 索引按它写）。 */
  readonly aiPid: number;
}

async function placeSeat(root: string, repo: string, spec: HeaderTerminal): Promise<Seat> {
  const cwd = join(repo, spec.address);
  mkdirSync(cwd, { recursive: true });
  const file = join(root, `${spec.address}.jsonl`);
  writeFileSync(file, spec.records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
  if (spec.app === "agy") return { spec, cwd, file, terminalPid: process.pid, aiPid: process.pid };
  const tree = await spawnProcessTree();
  return { spec, cwd, file, terminalPid: tree.rootPid, aiPid: tree.leafPid };
}

function seatTerminal(seat: Seat, createdMs: number): HerdrTerminal {
  const { spec, cwd } = seat;
  const command = spec.app === "agy" ? "agy" : "claude";
  return {
    address: spec.address, name: spec.name, parent: null, labels: { ...spec.labels }, argv: [command], cwd, state: "live", created_ms: createdMs,
    title: "", turn: 1, reported: true, pid: seat.terminalPid, status: { state: "working", app: spec.app }, status_ms: createdMs,
    foreground: { pid: seat.aiPid, name: command, argv: [command], cwd },
  };
}

function onlyPs(params: RemoteExecParams): HerdrExecResult {
  const [bin, ...args] = params.argv;
  if (bin !== "ps") return fakeHcExecResult({ code: 1, stderr: "only ps runs in the header page test core" });
  return fakeHcExecResult({ stdout: execFileSync("ps", args, { encoding: "buffer", stdio: ["ignore", "pipe", "pipe"] }) });
}

/** 进程内假 herdr-core：给定终端快照，machine.exec 里只让 ps 真在本机跑。 */
export function coreOf(terminals: readonly HerdrTerminal[]): HerdrClientPort {
  const snapshot = { terminals: [...terminals], hidden_finished: 0, machines: [] };
  return {
    start: async (handlers) => { await handlers.onSnapshot({ source: "initial", seq: 1, terminals, machines: [] }); },
    listTerminals: () => Promise.resolve(snapshot), listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => Promise.resolve(onlyPs(params)),
    readTerminalScreen: () => Promise.resolve({ text: "> working", complete: true, how: "screen", why: null }),
    isConnected: () => true, close: () => Promise.resolve(),
  };
}

const sessionOf = (address: string): string => `sess-header-${address}`;

function locatorOf(seats: readonly Seat[]): SessionLocatorPort {
  return {
    locate: (target) => {
      const seat = seats.find((s) => s.cwd === target.cwd);
      if (seat === undefined) return Promise.resolve({ kind: "empty" });
      const sessionId = ConversationSessionIdSchema.parse(sessionOf(seat.spec.address));
      return Promise.resolve({ kind: "located", session: { provider: target.provider, sessionId, filePath: seat.file, fullFilePath: null, fileExists: true } });
    },
  };
}

function seatAt(seats: readonly Seat[], address: string): Seat {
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
export async function pairedPage(server: RunningServer, context: BrowserContext, clock: boolean): Promise<Page> {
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
  readonly seats: readonly Seat[];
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
export interface HeaderBoard {
  readonly open: (vp: HeaderViewport, locale: HeaderLocale, options?: WindowOptions) => Promise<HeaderWindow>;
  /** 按后台现在的钟放（或改写）这个 AI 的对话自报额度，并让它终端里 Claude 进程的 by-pid 索引指向这份转存。 */
  readonly report: (address: string, spec: ReportSpec) => Promise<void>;
  /** 往这个 AI 的对话记录末尾追加一行（像 Claude Code 边跑边写那样）。 */
  readonly append: (address: string, record: JsonRecord) => void;
  /** 后台的钟与这个窗口的浏览器钟（须 open 时带 clock: true）一起往前拨。 */
  readonly advance: (win: HeaderWindow, ms: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

const ServerTimeSchema = z.object({ serverTime: z.string() });

function boardOf(live: Live, skew: (ms: number) => void, close: () => Promise<void>): HeaderBoard {
  return {
    open: (vp, locale, options = {}) => openWindow(live, vp, locale, options),
    report: async (address, spec) => {
      const nowMs = Date.parse(ServerTimeSchema.parse((await apiGet(live.server, "/agents")).body).serverTime);
      const stateDir = live.server.config.paths.stateDir;
      placeReport(stateDir, buildReport(sessionOf(address), spec, nowMs));
      placePidIndex(stateDir, seatAt(live.seats, address).aiPid, sessionOf(address), nowMs);
    },
    append: (address, record) => { appendRecord(seatAt(live.seats, address).file, record); },
    advance: async (win, ms) => {
      skew(ms);
      await win.page.clock.fastForward(ms);
    },
    close,
  };
}

/** 摆好隔离的 ORCA_HOME、家目录与只会失败的假 tailscale。 */
function isolatedConfig(root: string): { readonly env: Readonly<Record<string, string>>; readonly homeDir: string } {
  const [orcaHome, homeDir, tailscaleBin] = [join(root, "orca-home"), join(root, "home"), join(root, "fake-tailscale")];
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writeFileSync(tailscaleBin, "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  return { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscaleBin }, homeDir };
}

/** 起一次后台（每个终端一份对话记录）和共享浏览器；起到一半失败就自己收干净。 */
async function startHeaderBoard(terminals: readonly HeaderTerminal[]): Promise<HeaderBoard> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-header-page-")));
  let server: RunningServer | null = null;
  let skewMs = 0;
  const teardown = async (): Promise<void> => {
    await server?.stop();
    await cleanupTelemetry();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const repo = join(root, "header-repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
    const seats = await Promise.all(terminals.map((spec) => placeSeat(root, repo, spec)));
    const createdMs = Date.now() - 10 * 60_000;
    const herdrClient = coreOf(seats.map((seat, index) => seatTerminal(seat, createdMs + index * 1_000)));
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, herdrClient, sessionLocator: locatorOf(seats), claudeHomeDir: join(root, "claude-home"), configOptions: isolatedConfig(root),
    }), () => new Date(Date.now() + skewMs)));
    const live: Live = { server, contexts: createScopedBoardContexts(await getSharedBoardBrowser()), seats };
    return boardOf(live, (ms) => { skewMs += ms; }, async () => {
      await live.contexts.closeAll();
      await teardown();
    });
  } catch (err: unknown) {
    await teardown();
    throw err;
  }
}

/** 登记本文件的起后台与收尾：整份测试共用一个后台，用返回的函数取它，再用 open 开窗口。 */
export function useHeaderBoard(terminals: readonly HeaderTerminal[]): () => HeaderBoard {
  let starting: Promise<HeaderBoard> | null = null;
  let board: HeaderBoard | null = null;
  beforeAll(async () => {
    starting = startHeaderBoard(terminals);
    board = await starting;
  });
  afterAll(async () => {
    // beforeAll 超时的时候后台还在起：先杀已经登记的进程树，等它落定，再把后来起的收掉。
    await cleanupTelemetry();
    const [started] = await Promise.allSettled(starting === null ? [] : [starting]);
    if (started?.status === "fulfilled") await started.value.close();
    await cleanupTelemetry();
  });
  return () => {
    if (board === null) throw new Error("header board was not started");
    return board;
  };
}

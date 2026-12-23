// #979 验收测试夹具（#972 对话额度 3/4）：真后台读真转存文件 + 预打包看板 + 进程内假 herdr-core，共享浏览器。
// - 终端一律是没打 orca.account 的手工 Claude Code，没配 quota_command；每个终端一棵真起的两层进程树（终端 pid = 根，
//   终端里跑的 Claude 进程 = 子进程），herdr-core 的 machine.exec 里只有 ps 真在本机跑，后台按进程树把子进程 pid 对上 by-pid 索引。
// - 会话定位按 cwd 指到每个终端自己的对话记录，会话号 sess-979-<地址>；by-pid 索引也指向同一个会话号，所以不管后台
//   先走 by-pid 还是回落对话服务的当前对话，读到的都是同一份转存。
// - 浏览器里不拦额度请求（GET /quota/agents/{agentId} 真打到后台），只记每个 AI 被问了几次；cutQuota 之后一律按断网失败。
// - 后台的钟 = 真实时间 + 可拨偏移；open 时给 clock: true 就在页面装上 Playwright 时钟，advance 把后台和这个窗口一起往前拨。
// - 转存里的时间一律按后台的钟（GET /agents 的 serverTime）往前后推，看板「截至 …」也是按后台的钟算的。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, ConversationSessionIdSchema } from "@orca-board/contract";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrTerminal, RemoteExecParams } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { claudeReply, type HeaderLocale, type HeaderViewport } from "./board-header-model-context-943-test-fixture.ts";
import {
  apiGet, appendRecord, cleanupTelemetry, ownerLine, spawnProcessTree, type JsonRecord, type LiveProcessTree,
} from "./conversation-header-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { buildReport, placePidIndex, placeReport, type ReportSpec } from "./session-self-reported-quota-test-fixture.ts";

/** iPhone 竖屏 375×812，开触屏（按钮一律手指 tap）。 */
export const IPHONE_375: HeaderViewport = { width: 375, height: 812, touch: true };

/** 各语言下找元素用的字（由测试给）：圆圈按钮的读屏名与详情弹层（role=dialog）的标题。 */
export type DetailLabels = Readonly<Record<HeaderLocale, { readonly trigger: RegExp; readonly title: string }>>;

export interface QuotaTerminal979 {
  readonly address: string;
  /** 看板上的 AI 名字（页头标题）。 */
  readonly name: string;
}

interface Seat {
  readonly spec: QuotaTerminal979;
  readonly cwd: string;
  readonly records: string;
  readonly tree: LiveProcessTree;
}

export interface QuotaWindow979 {
  readonly page: Page;
  /** 页头里的上下文圆圈按钮（小红点画在它旁边）。 */
  readonly trigger: Locator;
  /**
   * 还是页头里这个圆圈按钮，但找的时候不跳过读屏隐藏的元素：手机底部抽屉是 modal，开着时背景（含页头）被加上 aria-hidden，
   * getByRole 默认就找不到它了。只用来量（小红点），不用来点；不取 first，页头里同名按钮不止一个就直接报错，不会量错按钮。
   */
  readonly triggerBehindSheet: Locator;
  /** 点圆圈弹出的「模型与用量」详情（电脑 Popover / 手机底部抽屉）。 */
  readonly sheet: Locator;
  /** 触屏窗口用手指 tap，电脑用鼠标 click。 */
  readonly press: (target: Locator) => Promise<void>;
  readonly openAgent: (address: string) => Promise<void>;
  /** 到目前为止这个窗口问了某个 AI 几次额度。 */
  readonly quotaAsks: (address: string) => number;
  readonly cutQuota: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface QuotaBoard979 {
  readonly open: (vp: HeaderViewport, locale: HeaderLocale, options?: { readonly clock?: boolean }) => Promise<QuotaWindow979>;
  /** 按后台现在的钟放（或改写）这个 AI 的转存，并让它终端里 Claude 进程的 by-pid 索引指向这份转存。 */
  readonly report: (address: string, spec: ReportSpec) => Promise<void>;
  /** 往这个 AI 的对话记录末尾追加一行（后台经对话流推遥测更新）。 */
  readonly append: (address: string, record: JsonRecord) => void;
  /** 后台的钟与这个窗口的浏览器钟（须 open 时带 clock: true）一起往前拨。 */
  readonly advance: (win: QuotaWindow979, ms: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

const sessionOf = (address: string): string => `sess-979-${address}`;
const QUOTA_PATH_RE = new RegExp(`^${API_PREFIX}/quota/agents/([^/]+)$`, "u");
const ServerTimeSchema = z.object({ serverTime: z.string() });

function onlyPs(params: RemoteExecParams): HerdrExecResult {
  const [bin, ...args] = params.argv;
  if (bin !== "ps") return fakeHcExecResult({ code: 1, stderr: "only ps runs in the #979 test core" });
  return fakeHcExecResult({ stdout: execFileSync("ps", args, { encoding: "buffer", stdio: ["ignore", "pipe", "pipe"] }) });
}

function seatTerminal(seat: Seat, createdMs: number): HerdrTerminal {
  const { spec, cwd, tree } = seat;
  const foreground = { pid: tree.leafPid, name: "claude", argv: ["claude"], cwd };
  return {
    address: spec.address, name: spec.name, parent: null, labels: {}, argv: ["claude"], cwd, state: "live", created_ms: createdMs,
    title: "", turn: 1, reported: true, pid: tree.rootPid, status: { state: "idle", app: "claude-code" }, status_ms: createdMs, foreground,
  };
}

/** 进程内假 herdr-core：给定终端快照，machine.exec 里只让 ps 真在本机跑（#986 复用）。 */
export function coreOf(terminals: readonly HerdrTerminal[]): HerdrClientPort {
  const snapshot = { terminals: [...terminals], hidden_finished: 0, machines: [] };
  return {
    start: async (handlers) => { await handlers.onSnapshot({ source: "initial", seq: 1, terminals, machines: [] }); },
    listTerminals: () => Promise.resolve(snapshot), listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => Promise.resolve(onlyPs(params)),
    readTerminalScreen: () => Promise.resolve({ text: "> idle", complete: true, how: "screen", why: null }),
    isConnected: () => true, close: () => Promise.resolve(),
  };
}

function locatorOf(seats: readonly Seat[]): SessionLocatorPort {
  return {
    locate: (target) => {
      const seat = seats.find((s) => s.cwd === target.cwd);
      if (seat === undefined) return Promise.resolve({ kind: "empty" });
      const sessionId = ConversationSessionIdSchema.parse(sessionOf(seat.spec.address));
      return Promise.resolve({ kind: "located", session: { provider: target.provider, sessionId, filePath: seat.records, fullFilePath: null, fileExists: true } });
    },
  };
}

interface Live {
  readonly labels: DetailLabels;
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
  readonly seats: readonly Seat[];
}

/** 开新页面、按需装 Playwright 时钟、用配对码登进看板，等侧栏项目列表出来（#986 复用）。 */
export async function pairedPage(server: RunningServer, context: BrowserContext, clock: boolean): Promise<Page> {
  const page = await context.newPage();
  if (clock) await page.clock.install();
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true });
  await list.first().waitFor({ state: "visible", timeout: 8_000 });
  return page;
}

async function openQuotaWindow(live: Live, vp: HeaderViewport, locale: HeaderLocale, clock: boolean): Promise<QuotaWindow979> {
  const context = await live.contexts.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch, locale, timezoneId: "Asia/Shanghai" });
  context.setDefaultTimeout(6_000);
  const asks = new Map<string, number>();
  context.on("request", (request) => {
    const hit = QUOTA_PATH_RE.exec(new URL(request.url()).pathname)?.[1];
    if (hit !== undefined) asks.set(decodeURIComponent(hit), (asks.get(decodeURIComponent(hit)) ?? 0) + 1);
  });
  const page = await pairedPage(live.server, context, clock);
  const header = page.getByTestId("conversation-view").locator("header").first();
  const press = (target: Locator): Promise<void> => (vp.touch ? target.tap() : target.click());
  return {
    page, press, trigger: header.getByRole("button", { name: live.labels[locale].trigger }).first(),
    triggerBehindSheet: header.getByRole("button", { name: live.labels[locale].trigger, includeHidden: true }),
    sheet: page.getByRole("dialog").filter({ hasText: live.labels[locale].title }).first(),
    openAgent: async (address) => {
      const seat = live.seats.find((s) => s.spec.address === address);
      if (seat === undefined) throw new Error(`no #979 terminal at ${address}`);
      await openAgentConversation(page, `m1:${address}`);
      await header.locator("h2").filter({ hasText: seat.spec.name }).waitFor({ state: "visible" });
      if (!vp.touch) await page.mouse.move(vp.width - 1, vp.height - 1);
    },
    quotaAsks: (address) => asks.get(`m1:${address}`) ?? 0,
    cutQuota: async () => {
      await context.route((url) => QUOTA_PATH_RE.test(url.pathname), (route) => route.abort("internetdisconnected"));
    },
    close: () => context.close(),
  };
}

function seatFor(root: string, repo: string, spec: QuotaTerminal979, tree: LiveProcessTree): Seat {
  const cwd = join(repo, spec.address);
  mkdirSync(cwd, { recursive: true });
  const records = join(root, `${spec.address}.jsonl`);
  const lines = [ownerLine(1, "how much quota is left on this account?"), claudeReply(2, "claude-opus-5-5", 237_000, "Checking the quota now.", "high")];
  writeFileSync(records, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return { spec, cwd, records, tree };
}

/** 起一次后台（每个终端一份对话记录、一棵进程树）和共享浏览器；每条测试用 open 开自己的窗口。 */
export async function startQuotaBoard(terminals: readonly QuotaTerminal979[], labels: DetailLabels): Promise<QuotaBoard979> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-header-979-")));
  const repo = join(root, "header-979-repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  const seats = await Promise.all(terminals.map(async (spec) => seatFor(root, repo, spec, await spawnProcessTree())));
  let skewMs = 0;
  const createdMs = Date.now() - 10 * 60_000;
  const env = { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0" };
  mkdirSync(join(env.ORCA_HOME, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "home"), { recursive: true, mode: 0o700 });
  const teardown = async (server: RunningServer | null): Promise<void> => {
    await server?.stop();
    await cleanupTelemetry();
    rmSync(root, { recursive: true, force: true });
  };
  let server: RunningServer | null = null;
  try {
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, herdrClient: coreOf(seats.map((seat) => seatTerminal(seat, createdMs))), sessionLocator: locatorOf(seats),
      claudeHomeDir: join(root, "claude-home"), configOptions: { env, homeDir: join(root, "home") },
    }), () => new Date(Date.now() + skewMs)));
    const live: Live = { labels, server, contexts: createScopedBoardContexts(await getSharedBoardBrowser()), seats };
    return boardOf(live, { skew: (ms) => { skewMs += ms; }, teardown: async () => { await live.contexts.closeAll(); await teardown(live.server); } });
  } catch (err: unknown) {
    await teardown(server);
    throw err;
  }
}

function boardOf(live: Live, hooks: { readonly skew: (ms: number) => void; readonly teardown: () => Promise<void> }): QuotaBoard979 {
  const seatAt = (address: string): Seat => {
    const seat = live.seats.find((s) => s.spec.address === address);
    if (seat === undefined) throw new Error(`no #979 terminal at ${address}`);
    return seat;
  };
  return {
    open: (vp, locale, options) => openQuotaWindow(live, vp, locale, options?.clock === true),
    report: async (address, spec) => {
      const nowMs = Date.parse(ServerTimeSchema.parse((await apiGet(live.server, "/agents")).body).serverTime);
      const stateDir = live.server.config.paths.stateDir;
      placeReport(stateDir, buildReport(sessionOf(address), spec, nowMs));
      placePidIndex(stateDir, seatAt(address).tree.leafPid, sessionOf(address), nowMs);
    },
    append: (address, record) => { appendRecord(seatAt(address).records, record); },
    advance: async (win, ms) => {
      hooks.skew(ms);
      await win.page.clock.fastForward(ms);
    },
    close: hooks.teardown,
  };
}

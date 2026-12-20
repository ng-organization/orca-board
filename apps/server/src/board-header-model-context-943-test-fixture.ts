// #943 验收测试夹具（#737 对话页头 2/2）：真后台 + 预打包看板 + 进程内假 herdr-core，共享浏览器。
// - 终端的 app / argv / 标签 / 名字由测试给，一律在「处理中」；看板编号是 m1:<地址>。每个终端一个工作目录（同一个 git 仓库下的子目录），
//   会话定位按 cwd 指到它自己的对话记录（Claude Code JSONL 或 agy transcript）。模型、强度、上下文用量由后台照 #940 从记录与标签算出来，
//   不在浏览器里伪造；要模拟自动压缩就往记录末尾追加 compact_boundary（后台经对话流推 conversation_telemetry_updated）。
// - 账号额度 GET /quota/agents/{agentId} 在浏览器里用 context.route 回测试给的数据（过 GetAgentQuotaOutputSchema），
//   没给的 AI 回「认不出账号」；记每个 AI 被问了几次；cutQuota 之后一律按断网失败。
// - 每条测试 open 开自己的浏览器窗口；press 在触屏窗口用 tap（手指），电脑用鼠标 click。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX, ConversationSessionIdSchema, GetAgentQuotaOutputSchema, type AgentProvider, type GetAgentQuotaOutput, type QuotaWindow,
} from "@orca-board/contract";
import type { BrowserContext, Locator, Page } from "playwright-core";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrTerminal } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, createScopedBoardContexts, getSharedBoardBrowser, mintBoardPairingCode, resolvePrebuiltBoardDist,
  type ScopedBoardContexts,
} from "./board-browser-test-fixture.ts";
import { conversationHeaderMenuTrigger, openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { appendRecord, type JsonRecord } from "./header-telemetry-940-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

export type HeaderLocale = "zh-CN" | "en";

export interface HeaderTerminal {
  readonly address: string;
  /** 看板上的 AI 名字（页头标题）。 */
  readonly name: string;
  readonly app: "claude-code" | "agy";
  readonly argv: readonly string[];
  readonly labels?: Readonly<Record<string, string>>;
  readonly records: readonly JsonRecord[];
}

export interface HeaderViewport {
  readonly width: number;
  readonly height: number;
  readonly touch: boolean;
}

export const PHONE: HeaderViewport = { width: 390, height: 844, touch: true };
export const DESKTOP: HeaderViewport = { width: 1280, height: 800, touch: false };

/** 各语言下找元素用的字（由测试给）：圆圈按钮的读屏名与详情弹层的标题。 */
export interface WindowLabels {
  readonly trigger: RegExp;
  readonly sheetTitle: string;
}

const T0_MS = Date.parse("2026-12-19T01:00:00.000Z");
const at = (second: number): string => new Date(T0_MS + second * 1_000).toISOString();

/** 一条 Claude Code 真回复：正文 text、message.model、顶层 effort（不给就不写）；message.usage 三项输入之和 = usedTokens。 */
export function claudeReply(second: number, model: string, usedTokens: number, text: string, effort?: string): JsonRecord {
  const usage = { input_tokens: 1_000, cache_creation_input_tokens: 9_000, cache_read_input_tokens: usedTokens - 10_000, output_tokens: 321 };
  return {
    type: "assistant", timestamp: at(second), ...(effort !== undefined ? { effort } : {}),
    message: { model, role: "assistant", type: "message", content: [{ type: "text", text }], usage },
  };
}

const providerOf = (spec: HeaderTerminal): AgentProvider => (spec.app === "agy" ? "agy" : "claude_code");

function toHerdrTerminal(spec: HeaderTerminal, cwd: string, index: number): HerdrTerminal {
  const created = T0_MS + index * 1_000;
  return {
    address: spec.address, name: spec.name, parent: null, labels: { ...spec.labels }, argv: [...spec.argv], cwd, state: "live",
    created_ms: created, title: "", turn: 1, reported: true, pid: process.pid, status: { state: "working", app: spec.app }, status_ms: created,
    foreground: { pid: process.pid, name: spec.argv[0] ?? spec.app, argv: [...spec.argv], cwd },
  };
}

function fakeCore(terminals: readonly HerdrTerminal[]): HerdrClientPort {
  return {
    start: async (handlers) => { await handlers.onSnapshot({ source: "initial", seq: 1, terminals, machines: [] }); },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: "machine.exec is not available in the #943 test core" })),
    readTerminalScreen: () => Promise.resolve({ text: "> working", complete: true, how: "screen", why: null }),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

interface Placed { readonly spec: HeaderTerminal; readonly cwd: string; readonly file: string }

function locatorFor(placed: readonly Placed[]): SessionLocatorPort {
  return {
    locate: (target) => {
      const hit = placed.find((p) => p.cwd === target.cwd);
      if (hit === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({ kind: "located", session: {
        provider: target.provider, sessionId: ConversationSessionIdSchema.parse(`sess-943-${hit.spec.address}`),
        filePath: hit.file, fullFilePath: null, fileExists: true,
      } });
    },
  };
}

// ───────── 账号额度回包 ─────────
type WindowSpec = number | "unlimited" | "not_reported";

function quotaWindow(spec: WindowSpec, resetInMinutes: number): QuotaWindow {
  if (spec === "unlimited" || spec === "not_reported") return { status: spec };
  return { status: "measured", usedPct: spec, resetsAt: new Date(Date.now() + resetInMinutes * 60_000).toISOString() };
}

const stamp = (): { readonly dataUpdatedAt: string; readonly fetchedAt: string; readonly stale: false } => {
  const now = new Date().toISOString();
  return { dataUpdatedAt: now, fetchedAt: now, stale: false };
};

const EMPTY_ACCOUNT = { accountId: null, slotNumber: null, shortName: null, poolKey: null, fiveHour: null, sevenDay: null } as const;

export interface MatchedQuota {
  readonly slot: number;
  readonly shortName: string | null;
  readonly poolKey?: string;
  readonly fiveHour: WindowSpec;
  readonly sevenDay: WindowSpec;
}

/** 认出账号：5 小时窗口 2 小时后重置，7 天窗口 3 天后重置；任一实测窗口 ≥ 80% 时 hasHighUsage。 */
export function quotaMatched(agentId: string, provider: AgentProvider, q: MatchedQuota): GetAgentQuotaOutput {
  const high = [q.fiveHour, q.sevenDay].some((w) => typeof w === "number" && w >= 80);
  return GetAgentQuotaOutputSchema.parse({
    agentId, provider, status: "matched", unavailableReason: null, accountId: String(q.slot), slotNumber: q.slot, shortName: q.shortName,
    poolKey: q.poolKey ?? null, fiveHour: quotaWindow(q.fiveHour, 120), sevenDay: quotaWindow(q.sevenDay, 3 * 24 * 60), hasHighUsage: high, ...stamp(),
  });
}

function quotaUnidentified(agentId: string, provider: AgentProvider): GetAgentQuotaOutput {
  return GetAgentQuotaOutputSchema.parse({
    agentId, provider, status: "unidentified", unavailableReason: null, ...EMPTY_ACCOUNT, hasHighUsage: false, ...stamp(),
  });
}

export function quotaNotConfigured(agentId: string, provider: AgentProvider): GetAgentQuotaOutput {
  return GetAgentQuotaOutputSchema.parse({
    agentId, provider, status: "unavailable", unavailableReason: "not_configured", ...EMPTY_ACCOUNT, hasHighUsage: false, ...stamp(),
  });
}

/** agentId → 这个 AI 的额度回包（每次请求时现算，重置时间跟着当前时间走）。 */
export type QuotaBook = Readonly<Record<string, () => GetAgentQuotaOutput>>;

const QUOTA_AGENT_RE = new RegExp(`^${API_PREFIX}/quota/agents/([^/]+)$`, "u");

// ───────── 浏览器窗口 ─────────
export interface HeaderWindow {
  readonly page: Page;
  readonly vp: HeaderViewport;
  readonly header: Locator;
  readonly meta: Locator;
  /** 页头里的常驻上下文圆圈按钮（按读屏名找）。 */
  readonly trigger: Locator;
  /** 页头「⋯」菜单按钮。 */
  readonly menu: Locator;
  /** 点圆圈弹出的详情（role=dialog，含标题「模型与用量」）。 */
  readonly sheet: Locator;
  readonly press: (target: Locator) => Promise<void>;
  /** 打开某个地址的 AI 的对话页，等页头换成它的名字。 */
  readonly openAgent: (address: string) => Promise<void>;
  readonly quotaCalls: (address: string) => number;
  /** 之后的额度请求一律按断网失败。 */
  readonly cutQuota: () => void;
  readonly close: () => Promise<void>;
}

export interface HeaderBoard {
  readonly agentId: (address: string) => string;
  readonly open: (vp: HeaderViewport, locale: HeaderLocale, book: QuotaBook) => Promise<HeaderWindow>;
  /** 往这个 AI 的对话记录末尾追加一行（像 Claude Code 边跑边写那样）。 */
  readonly append: (address: string, record: JsonRecord) => void;
  readonly close: () => Promise<void>;
}

interface Booted {
  readonly server: RunningServer;
  readonly contexts: ScopedBoardContexts<BrowserContext>;
  readonly placed: readonly Placed[];
  readonly labels: Readonly<Record<HeaderLocale, WindowLabels>>;
}

async function openWindow(booted: Booted, vp: HeaderViewport, locale: HeaderLocale, book: QuotaBook): Promise<HeaderWindow> {
  const context = await booted.contexts.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch, locale, timezoneId: "Asia/Shanghai" });
  context.setDefaultTimeout(6_000);
  const calls = new Map<string, number>();
  let offline = false;
  await context.route((url) => QUOTA_AGENT_RE.test(url.pathname), (route) => {
    const agentId = decodeURIComponent(QUOTA_AGENT_RE.exec(new URL(route.request().url()).pathname)?.[1] ?? "");
    calls.set(agentId, (calls.get(agentId) ?? 0) + 1);
    if (offline) return route.abort("internetdisconnected");
    const spec = booted.placed.find((p) => `m1:${p.spec.address}` === agentId)?.spec;
    const reply = book[agentId]?.() ?? quotaUnidentified(agentId, spec !== undefined ? providerOf(spec) : "claude_code");
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reply) });
  });
  const page = await context.newPage();
  await page.goto(`${booted.server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(booted.server))}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  const header = page.getByTestId("conversation-view").locator("header").first();
  return {
    page, vp, header, meta: header.getByTestId("conversation-header-meta").first(),
    trigger: header.getByRole("button", { name: booted.labels[locale].trigger }).first(),
    menu: conversationHeaderMenuTrigger(page),
    sheet: page.getByRole("dialog").filter({ hasText: booted.labels[locale].sheetTitle }).first(),
    press: (target) => (vp.touch ? target.tap() : target.click()),
    openAgent: async (address) => {
      const spec = booted.placed.find((p) => p.spec.address === address)?.spec;
      if (spec === undefined) throw new Error(`no #943 terminal at ${address}`);
      await openAgentConversation(page, `m1:${address}`);
      await header.locator("h2").filter({ hasText: spec.name }).waitFor({ state: "visible" });
      if (!vp.touch) await page.mouse.move(vp.width - 1, vp.height - 1);
    },
    quotaCalls: (address) => calls.get(`m1:${address}`) ?? 0,
    cutQuota: () => { offline = true; },
    close: () => context.close(),
  };
}

/** 起一次后台（每个终端一份对话记录）和共享浏览器；每条测试用 open 开自己的窗口。 */
export async function startHeaderBoard(
  terminals: readonly HeaderTerminal[], labels: Readonly<Record<HeaderLocale, WindowLabels>>,
): Promise<HeaderBoard> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-header-943-")));
  const repo = join(root, "header-943-repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  const placed = terminals.map((spec): Placed => {
    const cwd = join(repo, spec.address);
    mkdirSync(cwd, { recursive: true });
    const file = join(root, `${spec.address}.jsonl`);
    writeFileSync(file, spec.records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
    return { spec, cwd, file };
  });
  const [orcaHome, homeDir] = [join(root, "orca-home"), join(root, "home")];
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  let server: RunningServer | null = null;
  try {
    const herdrClient = fakeCore(placed.map((p, index) => toHerdrTerminal(p.spec, p.cwd, index)));
    server = await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, herdrClient, sessionLocator: locatorFor(placed), claudeHomeDir: join(root, "claude-home"),
      configOptions: { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0" }, homeDir },
    })));
    const booted: Booted = { server, contexts: createScopedBoardContexts(await getSharedBoardBrowser()), placed, labels };
    const liveServer = server;
    return {
      agentId: (address) => `m1:${address}`,
      open: (vp, locale, book) => openWindow(booted, vp, locale, book),
      append: (address, record) => {
        const hit = placed.find((p) => p.spec.address === address);
        if (hit === undefined) throw new Error(`no #943 terminal at ${address}`);
        appendRecord(hit.file, record);
      },
      close: async () => {
        await booted.contexts.closeAll();
        await liveServer.stop();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (err: unknown) {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

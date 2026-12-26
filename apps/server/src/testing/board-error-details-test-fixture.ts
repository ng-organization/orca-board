import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ListRecentErrorsOutputSchema, parseJson, type RecentErrorEntry,
} from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { FakeNameCore } from "./board-rename-core-test-fixture.ts";
import { folderIn } from "./board-rename-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

// #1040 验收夹具：真实后台（startServer 内部即 createHttpApp + createFileLogger，诊断日志落在临时 ORCA_HOME 下）
// + 真实打包的看板 + 共享浏览器（withBoardTools → getSharedBoardBrowser）。两台假终端：
// err-alpha 下的 m1:t1、err-beta 下的 m1:t2。failLocate 让某个文件夹下的 AI「定位对话文件」时抛出未预料的异常，
// 后台读取对话这一步（conversations.get）就回 500 INTERNAL_ERROR（带 errorId / step / summary）。
// 只按外面看得见的东西认：看板上看得见的字、无障碍名字、标题角色；不认新组件的类名或 data-testid。
// 看板约定（工单 #1040「要做」里写明的）：
// - 出错提示里「点开看简短原因」的开关是标准的展开钮：带 aria-expanded（或原生 details/summary），默认收起；
// - 「最近出错记录」页沿用 MainStageSubpageFrame（一个 section，标题是 heading），页头有「刷新」按钮；
// - 侧栏页头（data-testid="sidebar-header"）右侧有名字含「出错记录」的图标按钮；提示里的直达按钮名字也指向这一页。

const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const WAIT = { timeout: 8_000, interval: 100 } as const;
const ACT = { timeout: 8_000 } as const;
const PHONE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
const TOGGLE_SELECTOR = '[aria-expanded]:not([aria-haspopup]), summary';

type ErrorProject = "err-alpha" | "err-beta";
type BoardView = "desktop" | "phone";

interface ErrorBoardEnv {
  readonly server: RunningServer;
  /** 让 `project` 文件夹下的 AI 定位对话文件时抛 `message`；null 恢复成「没有对话文件」。 */
  readonly failLocate: (project: ErrorProject, message: string | null) => void;
  /** 登录后的看板页面：desktop 为 1280×800 鼠标；phone 为 390×844、hasTouch。 */
  readonly open: (view: BoardView, locale: "zh-CN" | "en-US") => Promise<Page>;
}

export async function withErrorBoard(body: (env: ErrorBoardEnv) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-error-details-1040-")));
    const core = await FakeNameCore.start([
      { address: "t1", name: "alpha-agent", cwd: makeRepo(join(root, "err-alpha"), null) },
      { address: "t2", name: "beta-agent", cwd: makeRepo(join(root, "err-beta"), null) },
    ], []);
    const causes = new Map<string, string>();
    const sessionLocator: SessionLocatorPort = {
      locate: (target) => {
        const cause = causes.get(basename(target.cwd));
        return cause === undefined ? Promise.resolve({ kind: "empty" }) : Promise.reject(new Error(cause));
      },
    };
    let server: RunningServer | null = null;
    try {
      const env = {
        ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(root), HC_SESSION: "orca-error-details-1040-test",
        XDG_RUNTIME_DIR: folderIn(root, "xdg-run"), XDG_DATA_HOME: folderIn(root, "xdg-data"), XDG_CONFIG_HOME: folderIn(root, "xdg-config"),
      };
      server = await bootWithBoardClock((now) => startServer({
        boardDistDir: tools.distDir, sessionLocator, now,
        configOptions: { env, homeDir: folderIn(root, "home"), readFileText: () => FAST_TOML },
      }));
      const live = server;
      await body({
        server: live,
        failLocate: (project, message) => { if (message === null) causes.delete(project); else causes.set(project, message); },
        open: (view, locale) => tools.openBoard(live, locale, view === "phone" ? { viewport: PHONE, hasTouch: true } : { viewport: DESKTOP }),
      });
    } finally {
      if (server !== null) await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

function apiHeaders(server: RunningServer): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
}

/** 后台「最近出错记录」接口（GET /api/board/recent-errors）当前返回的全部条目。 */
async function listRecentErrors(server: RunningServer): Promise<readonly RecentErrorEntry[]> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/board/recent-errors`, { headers: apiHeaders(server) });
  const text = await res.text();
  expect(res.status, `GET ${API_PREFIX}/board/recent-errors：${text}`).toBe(200);
  return parseJson(text, ListRecentErrorsOutputSchema).items;
}

/** 等到最近出错记录接口里出现满足 `match` 的一条并返回它。 */
export async function waitForRecentError(server: RunningServer, match: (entry: RecentErrorEntry) => boolean): Promise<RecentErrorEntry> {
  return vi.waitFor(async () => {
    const found = (await listRecentErrors(server)).find(match);
    if (found === undefined) throw new Error("no matching entry in the recent-errors API yet");
    return found;
  }, WAIT);
}

async function conversationReadStatus(server: RunningServer, agentId: string): Promise<number> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents/${agentId}/conversation`, { headers: apiHeaders(server) });
  await res.text();
  return res.status;
}

/** 直接经 HTTP 读 `agentId` 的对话 `times` 次，每次都必须是 500（先等后台认出这台终端）。 */
export async function failConversationReads(server: RunningServer, agentId: string, times: number): Promise<void> {
  await vi.waitFor(async () => { expect(await conversationReadStatus(server, agentId), `${agentId} conversation read`).toBe(500); }, WAIT);
  for (let attempt = 1; attempt < times; attempt += 1) {
    expect(await conversationReadStatus(server, agentId), `${agentId} conversation read #${String(attempt + 1)}`).toBe(500);
  }
}

/** 后台临时目录里 diagnostic.jsonl 中提到 `errorId` 的行。 */
export function diagnosticLinesWith(server: RunningServer, errorId: string): readonly string[] {
  const file = join(server.config.paths.logDir, "diagnostic.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.includes(errorId));
}

/** 出错提示和出错记录里都不准出现的原文片段：本机路径、账号、机器名、Tailscale 域名、密钥、测试文件名（堆栈）。 */
export function leakFragments(extra: readonly string[]): readonly string[] {
  const host = hostname();
  const hostFragments = host.length >= 4 && host.toLowerCase() !== "localhost" ? [host] : [];
  return ["/Users/alice/private/doc.txt", "/Users/alice", "alice@example.com", "error-details-test-fixture", ...hostFragments, ...extra];
}

/** 打开 `agentId` 的对话：desktop 在左栏里用鼠标点，phone 在手机首页列表里用手指轻触。 */
export async function openConversationIn(page: Page, agentId: string, view: BoardView): Promise<void> {
  const act = (target: Locator): Promise<void> => (view === "phone" ? target.tap() : target.click());
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  const openButton = list.getByTestId(`agent-open-${agentId}`).filter({ visible: true }).first();
  await vi.waitFor(async () => {
    const collapsed = list.locator('[aria-expanded="false"]').filter({ visible: true });
    for (let round = 0; round < 20 && (await openButton.count()) === 0 && (await collapsed.count()) > 0; round += 1) {
      await act(collapsed.first());
    }
    expect(await openButton.count(), `agent-open-${agentId} is visible`).toBeGreaterThan(0);
  }, WAIT);
  await act(openButton);
  await page.getByTestId("conversation-view").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

interface PromptTarget {
  readonly errorId: string;
  /** 具体步骤名（如「读取对话失败」）。 */
  readonly step: RegExp;
  /** 可否重试的说明。 */
  readonly retry: RegExp;
  /** 笼统旧句（看见了就不算合格提示）。 */
  readonly generic: readonly string[];
  /** 设了就先把找到的提示框文字整个换成它，再读（模拟提示退回笼统旧句）。 */
  readonly replaceBoxWith?: string;
}

const PromptFactsSchema = z.object({
  idShown: z.boolean(), stepShown: z.boolean(), retryShown: z.boolean(), genericShown: z.boolean(), boxed: z.boolean(),
  boxText: z.string().nullable(), boxRight: z.number().nullable(),
});
type PromptFacts = z.infer<typeof PromptFactsSchema>;

/** 合格的详细出错提示：编号、步骤名、可否重试都看得见，笼统旧句看不见，三者同在一个自成一块、带展开钮的提示框里。 */
export const DETAILED_PROMPT = { idShown: true, stepShown: true, retryShown: true, genericShown: false, boxed: true } as const;

/**
 * 读页面上看得见的出错提示。提示框 = 同时含编号、步骤名、可否重试说明和展开钮的最小可见元素；
 * boxed 要求找得到它，且它自成一块、不是整页（不含页头 header、输入框或整个对话区）。
 */
export async function readPromptFacts(page: Page, target: PromptTarget): Promise<PromptFacts> {
  const args = JSON.stringify({
    id: target.errorId, step: [target.step.source, target.step.flags], retry: [target.retry.source, target.retry.flags],
    generic: target.generic, toggle: TOGGLE_SELECTOR, replace: target.replaceBoxWith ?? null,
  });
  const raw: unknown = await page.evaluate(`((a) => {
    const seen = (el) => el.checkVisibility({ visibilityProperty: true });
    const textOf = (el) => (el.innerText ?? "").replace(/\\s+/g, " ");
    const stepRe = new RegExp(a.step[0], a.step[1]);
    const retryRe = new RegExp(a.retry[0], a.retry[1]);
    const holds = (t) => t.includes(a.id) && stepRe.test(t) && retryRe.test(t);
    let box = null;
    for (const el of document.body.querySelectorAll("*")) { if (seen(el) && el.querySelector(a.toggle) !== null && holds(textOf(el))) box = el; }
    if (box !== null && a.replace !== null) box.textContent = a.replace;
    const bodyText = textOf(document.body);
    const local = box !== null && !box.matches("header") && box.querySelector('header, textarea, [contenteditable="true"], [data-testid="conversation-view"]') === null;
    return {
      idShown: bodyText.includes(a.id), stepShown: stepRe.test(bodyText), retryShown: retryRe.test(bodyText),
      genericShown: a.generic.some((g) => bodyText.includes(g)),
      boxed: local,
      boxText: box === null ? null : textOf(box), boxRight: box === null ? null : box.getBoundingClientRect().right,
    };
  })(${args})`);
  return PromptFactsSchema.parse(raw);
}

/** 等到详细出错提示出现（编号、步骤名、可否重试都在一个带展开钮的提示框里），返回读到的内容。 */
export async function waitForDetailedPrompt(page: Page, target: PromptTarget): Promise<PromptFacts> {
  return vi.waitFor(async () => {
    const facts = await readPromptFacts(page, target);
    expect(facts, `prompt shows ${target.errorId}, the step name and the retry note, not the generic sentence`).toMatchObject(DETAILED_PROMPT);
    return facts;
  }, WAIT);
}

const CONVERSATION_GET_URL = /\/api\/agents\/[^/]+\/conversation(?:\?|$)/u;
const ErrorBodySchema = z.looseObject({ data: z.looseObject({ params: z.record(z.string(), z.unknown()) }) });
const DROPPED_HEADERS: ReadonlySet<string> = new Set(["content-length", "content-encoding"]);

function withoutErrorId(text: string): string {
  const body = parseJson(text, ErrorBodySchema);
  const params = Object.fromEntries(Object.entries(body.data.params).filter(([key]) => key !== "errorId"));
  return JSON.stringify({ ...body, data: { ...body.data, params } });
}

/** 拦下看板读取对话的响应：调用返回的函数之后，500 出错响应里的 data.params.errorId 被去掉再交给看板。 */
export async function interceptConversationErrorIds(page: Page): Promise<() => void> {
  let strip = false;
  await page.route(CONVERSATION_GET_URL, async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    const headers = Object.fromEntries(Object.entries(response.headers()).filter(([key]) => !DROPPED_HEADERS.has(key.toLowerCase())));
    await route.fulfill({ response, headers, body: strip && response.status() === 500 ? withoutErrorId(text) : text });
  });
  return () => { strip = true; };
}

/** 提示框里的展开钮（看简短原因）。 */
export function promptToggle(page: Page, errorId: string): Locator {
  return page.locator("body *").filter({ visible: true }).filter({ hasText: errorId }).filter({ has: page.locator(TOGGLE_SELECTOR) })
    .last().locator(TOGGLE_SELECTOR).filter({ visible: true }).first();
}

/** 页面上看得见、含 `text` 的元素个数。 */
export function countVisibleText(page: Page, text: string): Promise<number> {
  return page.getByText(text).filter({ visible: true }).count();
}

/** 「最近出错记录」页：标题为 `title` 的那个 section。 */
function recentErrorsPage(page: Page, title: RegExp): Locator {
  return page.locator("section").filter({ visible: true }).filter({ has: page.getByRole("heading", { name: title }) }).last();
}

/** 从侧栏页头的「出错记录」图标按钮打开最近出错记录页（桌面，鼠标）。 */
export async function openRecentErrorsFromSidebar(page: Page, entryName: RegExp, title: RegExp): Promise<Locator> {
  await page.locator('aside.board-sidebar [data-testid="sidebar-header"]').getByRole("button", { name: entryName }).first().click(ACT);
  const view = recentErrorsPage(page, title);
  await view.waitFor({ state: "visible", timeout: 8_000 });
  return view;
}

/** 手指轻触出错提示里的直达按钮（不是展开钮），打开最近出错记录页。 */
export async function tapRecentErrorsShortcut(page: Page, name: RegExp, title: RegExp): Promise<Locator> {
  const notToggle = page.locator(":not([aria-expanded]):not(summary)");
  await page.getByRole("button", { name }).or(page.getByRole("link", { name })).and(notToggle).filter({ visible: true }).first().tap(ACT);
  const view = recentErrorsPage(page, title);
  await view.waitFor({ state: "visible", timeout: 8_000 });
  return view;
}

/** `region` 里含 `errorId` 的那一条记录中的展开钮（看原因）。 */
export function rowToggle(region: Locator, errorId: string): Locator {
  return region.locator("*").filter({ visible: true }).filter({ hasText: errorId }).filter({ has: region.page().locator(TOGGLE_SELECTOR) })
    .last().locator(TOGGLE_SELECTOR).filter({ visible: true }).first();
}

/** `region` 里同时含 `errorId` 与 `marker` 的最小可见元素（列表里那一条）的文字。 */
export async function rowTextOf(region: Locator, errorId: string, marker: string): Promise<string> {
  const row = region.locator("*").filter({ visible: true }).filter({ hasText: errorId }).filter({ hasText: marker }).last();
  return (await row.innerText()).replace(/\s+/gu, " ").trim();
}

/** 某段文字里 `needle` 出现的次数。 */
export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const OverflowSchema = z.object({ scrollWidth: z.number(), clientWidth: z.number(), innerWidth: z.number() });

/** 页面横向是否溢出：document.documentElement.scrollWidth 与 clientWidth / window.innerWidth。 */
async function readHorizontalOverflow(page: Page): Promise<z.infer<typeof OverflowSchema>> {
  const raw: unknown = await page.evaluate(
    "({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, innerWidth: window.innerWidth })",
  );
  return OverflowSchema.parse(raw);
}

/** 断言整页没有横向溢出（scrollWidth 不超过 clientWidth 和 innerWidth）。 */
export async function expectNoHorizontalOverflow(page: Page, where: string): Promise<void> {
  const m = await readHorizontalOverflow(page);
  expect(m.scrollWidth, `${where}: scrollWidth ${String(m.scrollWidth)} > clientWidth ${String(m.clientWidth)}`).toBeLessThanOrEqual(m.clientWidth);
  expect(m.scrollWidth, `${where}: scrollWidth ${String(m.scrollWidth)} > innerWidth ${String(m.innerWidth)}`).toBeLessThanOrEqual(m.innerWidth);
}

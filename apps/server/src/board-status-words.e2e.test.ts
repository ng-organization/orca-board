import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #458（#422 第 3 步，照决定第 74 条）状态换叫法，在真浏览器里从外面看。
// 假 herdr-core 在一个仓库里摆出六种状态的 AI（等你分要批准、要回答、要登录三个），看板 1280×800、中英文各开一遍。
// 「左栏」= 页面上最外层看得见的 <aside> / role="complementary"；左栏里收着的地方（aria-expanded="false"）全点开。
// 「左栏 AI 行」= 左栏里自己显示这个 AI 名字的那个 treeitem；这一行「自己的」东西 = 不属于里面别的 treeitem 的元素。
// 「对话页头」= 点开这个 AI 后，左栏外写着它名字的二级标题所在的 <header>。
// 打开 AI 时拦掉「标看过」请求，让待查看的 AI 一直是待查看。
type Locale = "zh-CN" | "en";
type HcState = "working" | "done" | "idle" | "unreported" | "permission" | "question" | "auth" | "error";

interface Ai {
  readonly name: string;
  readonly hc: HcState;
  /** What the server's `/api/agents` says today (status computation must not change). */
  readonly computed: { readonly status: string; readonly waitingKind: string | null };
  readonly words: Readonly<Record<Locale, string>>;
  /** The text shown for this status before #458 (must be gone). */
  readonly before: Readonly<Record<Locale, string>>;
}

const AIS: readonly Ai[] = [
  { name: "busy-bee", hc: "working", computed: { status: "working", waitingKind: null }, words: { "zh-CN": "处理中", en: "Processing" }, before: { "zh-CN": "在干活", en: "Working" } },
  { name: "fresh-note", hc: "done", computed: { status: "new_reply", waitingKind: null }, words: { "zh-CN": "待查看", en: "To review" }, before: { "zh-CN": "有新回复", en: "New reply" } },
  { name: "calm-lake", hc: "idle", computed: { status: "idle", waitingKind: null }, words: { "zh-CN": "完成", en: "Done" }, before: { "zh-CN": "空着", en: "Idle" } },
  { name: "mute-bird", hc: "unreported", computed: { status: "unreported", waitingKind: null }, words: { "zh-CN": "未知", en: "Unknown" }, before: { "zh-CN": "不报状态", en: "Unreported" } },
  { name: "ask-perm", hc: "permission", computed: { status: "waiting", waitingKind: "approval" }, words: { "zh-CN": "等你 · 要批准", en: "Waiting · Approval" }, before: { "zh-CN": "等你 · 要批准", en: "Waiting · Approval" } },
  { name: "ask-question", hc: "question", computed: { status: "waiting", waitingKind: "answer" }, words: { "zh-CN": "等你 · 要回答", en: "Waiting · Answer" }, before: { "zh-CN": "等你 · 要回答", en: "Waiting · Answer" } },
  { name: "ask-login", hc: "auth", computed: { status: "waiting", waitingKind: "login" }, words: { "zh-CN": "等你 · 要登录", en: "Waiting · Login" }, before: { "zh-CN": "等你 · 要登录", en: "Waiting · Login" } },
  { name: "broken-pipe", hc: "error", computed: { status: "error", waitingKind: null }, words: { "zh-CN": "出错", en: "Error" }, before: { "zh-CN": "出错", en: "Error" } },
];
const LOCALES: readonly Locale[] = ["zh-CN", "en"];
const OLD_WORDS: Readonly<Record<Locale, RegExp>> = {
  "zh-CN": /在干活|有新回复|空着|不报状态/u,
  en: /\b(?:working|new reply|idle|unreported)\b/iu,
};

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const PROJECT = "words-repo";
const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const MARK_READ_URL = /\/agents\/[^/]+\/read(?:\?|$)/u;

function hcStatus(state: HcState): Record<string, unknown> {
  const app = "claude-code";
  if (state === "unreported") return { turn: 0, reported: false, status: null };
  if (state === "permission" || state === "question" || state === "auth") return { turn: 1, reported: true, status: { state: "blocked", kind: state, app } };
  return { turn: 1, reported: true, status: { state, app } };
}

function hcRecord(cwd: string, ai: Ai, index: number): Record<string, unknown> {
  const created = Date.parse("2026-12-10T08:00:00.000Z") + index * 1_000;
  const pid = 7_000 + index;
  return {
    ...hcStatus(ai.hc), address: `t${String(index + 1)}`, name: ai.name, labels: {}, parent: null, title: "", state: "live",
    cwd, argv: ["claude"], pid, foreground: { pid: pid + 100, name: "claude", argv: ["claude"], cwd },
    created_ms: created, status_ms: created + 30_000,
  };
}

// Only `hc connect` (newline JSON-RPC over stdin/stdout) is faked; anything else exits at once.
function writeFakeHc(rootDir: string, records: readonly Record<string, unknown>[]): string {
  const binPath = join(rootDir, "fake-hc-status-words");
  writeFileSync(binPath, `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv[2] !== "connect") { process.stderr.write("fake hc (#458): connect only\\n"); process.exit(2); }
const terminals = ${JSON.stringify(records)};
const answers = {
  "hello": () => ({ core: { id: "words-458-core", name: "words-458-host" } }),
  "events.subscribe": () => ({ seq: 1, terminals }),
  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }),
  "machine.list": () => ({ machines: [] }),
  "terminal.read": () => ({ text: "WORDS_458_SCREEN", complete: true, how: "screen", why: null }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const request = JSON.parse(line);
  const answer = answers[request.method];
  if (answer !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: answer() }) + "\\n");
});
`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

let rootDir = "";
let server: RunningServer | null = null;
let browser: Browser | null = null;

beforeAll(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "orca-board-status-words-458-"));
  const projectDir = join(rootDir, PROJECT);
  mkdirSync(projectDir, { recursive: true });
  execFileSync("git", ["init", "-q", projectDir], { stdio: "ignore" });
  const hcBin = writeFakeHc(rootDir, AIS.map((ai, index) => hcRecord(projectDir, ai, index)));
  const distDir = join(rootDir, "dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "isolated-board-status-words-e2e-458",
    XDG_RUNTIME_DIR: join(rootDir, "runtime"), XDG_DATA_HOME: join(rootDir, "data"),
  };
  server = await bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator: EMPTY_SESSIONS, now }));
  browser = await chromium.launch({
    executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
  });
});

afterAll(async () => {
  if (browser !== null) await browser.close();
  if (server !== null) await server.stop();
  if (rootDir !== "") rmSync(rootDir, { recursive: true, force: true });
});

function running(): { readonly server: RunningServer; readonly browser: Browser } {
  if (server === null || browser === null) throw new Error("server or browser did not start");
  return { server, browser };
}

async function ownerCall(method: "GET" | "POST", path: string): Promise<string> {
  const res = await fetch(`${running().server.baseUrl}${path}`, {
    method, headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${running().server.ownerToken}` },
  });
  if (res.status !== 200) throw new Error(`${method} ${path} failed with ${String(res.status)}`);
  return res.text();
}

const ListedAgentSchema = z.object({ name: z.string(), status: z.string(), waitingKind: z.string().nullable() });

/** Every object in the `/api/agents` answer that looks like an AI (has a name, a status and a waiting kind). */
function listedAgents(value: unknown): Record<string, unknown> {
  const parsed = ListedAgentSchema.safeParse(value);
  if (parsed.success) return { [parsed.data.name]: { status: parsed.data.status, waitingKind: parsed.data.waitingKind } };
  if (typeof value !== "object" || value === null) return {};
  const found: Record<string, unknown> = {};
  for (const child of Object.values(value)) Object.assign(found, listedAgents(child));
  return found;
}

async function readListedAgents(): Promise<Record<string, unknown>> {
  return listedAgents(parseJson(await ownerCall("GET", "/api/agents"), z.unknown()));
}

const LEFT_COLUMN_JS = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
  const all = [...document.querySelectorAll('aside, [role="complementary"]')].filter(shown);
  return all.find((el) => !all.some((other) => other !== el && other.contains(el))) ?? null;
})`;
const COLLAPSED = 'button[aria-expanded="false"], [role="button"][aria-expanded="false"], [role="treeitem"][aria-expanded="false"]';
const MAX_EXPAND_CLICKS = 30;

async function hasLeftColumn(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`${LEFT_COLUMN_JS}() !== null`));
}

/** Opens the board in `locale` with the left column showing and every collapsed place in it opened. */
async function openBoard(locale: Locale): Promise<Page> {
  const context = await running().browser.newContext({ viewport: { width: 1280, height: 800 }, locale });
  const page = await context.newPage();
  await page.route(MARK_READ_URL, (route) => route.request().method() === "POST" ? route.abort() : route.continue());
  const code = await mintBoardPairingCode(running().server);
  await page.goto(`${running().server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await expandCollapsedProjects(page);
  if (!(await hasLeftColumn(page))) {
    await expandAll(page.locator("body"));
    await page.getByText(AIS[0]?.name ?? "", { exact: true }).first().click();
  }
  await expect.poll(() => hasLeftColumn(page), { message: `${locale}：左栏出来了`, timeout: 5_000 }).toBe(true);
  const column = page.locator("aside, [role=complementary]").filter({ visible: true }).first();
  await expandAll(column);
  for (const ai of AIS) await column.getByText(ai.name, { exact: true }).first().waitFor({ state: "visible", timeout: 5_000 });
  await page.mouse.move(1_279, 799);
  return page;
}

async function expandAll(scope: Locator): Promise<void> {
  for (let i = 0; i < MAX_EXPAND_CLICKS; i += 1) {
    const toggle = scope.locator(COLLAPSED).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await toggle.click();
  }
}

const RowSchema = z.object({ count: z.number(), ariaLabels: z.array(z.string()), titles: z.array(z.string()), text: z.string() });
type Row = z.infer<typeof RowSchema>;

async function readSidebarRow(page: Page, name: string): Promise<Row> {
  return RowSchema.parse(await page.evaluate(`((name) => {
    const column = ${LEFT_COLUMN_JS}();
    const empty = { count: 0, ariaLabels: [], titles: [], text: "" };
    if (column === null) return empty;
    const ownedBy = (row) => [row, ...row.querySelectorAll("*")].filter((el) => el === row || el.closest('[role="treeitem"]') === row);
    const rows = [...column.querySelectorAll('[role="treeitem"]')].filter((row) =>
      ownedBy(row).some((el) => el.childElementCount === 0 && el.textContent.trim() === name));
    if (rows.length !== 1) return { ...empty, count: rows.length };
    const own = ownedBy(rows[0]);
    const attrs = (attr) => own.map((el) => el.getAttribute(attr)).filter((v) => v !== null);
    const text = own.flatMap((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent)).join(" ");
    return { count: 1, ariaLabels: attrs("aria-label"), titles: attrs("title"), text };
  })(${JSON.stringify(name)})`));
}

/** The same expected verdict for every AI in both languages, keyed `<locale> <name>`. */
function everyAi(want: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(LOCALES.flatMap((locale) => AIS.map((ai) => [`${locale} ${ai.name}`, want])));
}

function sidebarVerdict(row: Row, ai: Ai, locale: Locale): Record<string, unknown> {
  const all = [...row.ariaLabels, ...row.titles, row.text];
  return {
    左栏里正好一行: row.count === 1,
    读屏文字有新叫法: row.ariaLabels.some((label) => label.includes(ai.words[locale])),
    悬停提示有新叫法: row.titles.some((title) => title.includes(ai.words[locale])),
    旧叫法: all.filter((text) => OLD_WORDS[locale].test(text)),
  };
}

it("#458 标准 2 看板上·左栏：六种状态的 AI 在中、英文下，左栏 AI 行的读屏文字（aria-label）和鼠标悬停提示（title）是新叫法，这一行里不再出现旧叫法", async () => {
  const want = { 左栏里正好一行: true, 读屏文字有新叫法: true, 悬停提示有新叫法: true, 旧叫法: [] };
  const got: Record<string, unknown> = {};
  const detail: Record<string, Row> = {};
  for (const locale of LOCALES) {
    const page = await openBoard(locale);
    for (const ai of AIS) {
      const row = await readSidebarRow(page, ai.name);
      detail[`${locale} ${ai.name}`] = row;
      got[`${locale} ${ai.name}`] = sidebarVerdict(row, ai, locale);
    }
    await page.context().close();
  }
  expect(got, `左栏 AI 行（量到 ${JSON.stringify(detail)}）`).toEqual(everyAi(want));
});

const HeaderSchema = z.object({ found: z.boolean(), text: z.string(), ariaLabels: z.array(z.string()), titles: z.array(z.string()) });
type Header = z.infer<typeof HeaderSchema>;

async function readHeader(page: Page, name: string): Promise<Header> {
  return HeaderSchema.parse(await page.evaluate(`((name) => {
    const column = ${LEFT_COLUMN_JS}();
    const heading = [...document.querySelectorAll("h2")].find((h) => (column === null || !column.contains(h)) && h.textContent.trim() === name);
    if (heading === undefined) return { found: false, text: "", ariaLabels: [], titles: [] };
    const header = heading.closest("header") ?? heading.parentElement;
    const all = [header, ...header.querySelectorAll("*")];
    const attrs = (attr) => all.map((el) => el.getAttribute(attr)).filter((v) => v !== null);
    return { found: true, text: header.innerText, ariaLabels: attrs("aria-label"), titles: attrs("title") };
  })(${JSON.stringify(name)})`));
}

function headerVisibleStatusWord(ai: Ai, locale: Locale): string {
  if (ai.computed.status === "waiting") {
    return locale === "zh-CN" ? "等你" : "Waiting";
  }
  return ai.words[locale];
}

async function openConversation(page: Page, ai: Ai, locale: Locale): Promise<Header> {
  const column = page.locator("aside, [role=complementary]").filter({ visible: true }).first();
  await column.getByText(ai.name, { exact: true }).first().click();
  const visibleWord = headerVisibleStatusWord(ai, locale);
  const shown = (header: Header): boolean => header.found && (header.text.includes(visibleWord) || header.text.includes(ai.before[locale]));
  await expect.poll(async () => shown(await readHeader(page, ai.name)), { message: `${locale}：${ai.name} 的对话页头出来了、写着状态`, timeout: 5_000 }).toBe(true);
  return readHeader(page, ai.name);
}

it("#458 标准 2 看板上·对话页头：六种状态的 AI 在中、英文下，对话页头显示新叫法（等你可见字折叠、读屏与悬停写全），页头的文字、读屏文字、悬停提示里不再出现旧叫法", async () => {
  const want = { 页头有新叫法: true, 读屏与悬停有完整叫法: true, 旧叫法: [] };
  const got: Record<string, unknown> = {};
  const detail: Record<string, Header> = {};
  for (const locale of LOCALES) {
    const page = await openBoard(locale);
    for (const ai of AIS) {
      const header = await openConversation(page, ai, locale);
      detail[`${locale} ${ai.name}`] = header;
      got[`${locale} ${ai.name}`] = {
        页头有新叫法: header.text.includes(headerVisibleStatusWord(ai, locale)),
        读屏与悬停有完整叫法: header.ariaLabels.some((s) => s.includes(ai.words[locale])) && header.titles.some((s) => s.includes(ai.words[locale])),
        旧叫法: [header.text, ...header.ariaLabels, ...header.titles].filter((text) => OLD_WORDS[locale].test(text)),
      };
    }
    await page.context().close();
  }
  expect(got, `对话页头（量到 ${JSON.stringify(detail)}）`).toEqual(everyAi(want));
});

it("#458 标准 4 判定不变：同样的假 herdr-core 上报，后台 /api/agents 给出的 status、waitingKind 跟改前一样（六种状态、三种等你）", async () => {
  const want = Object.fromEntries(AIS.map((ai) => [ai.name, ai.computed]));
  await expect.poll(readListedAgents, { message: "后台对六种状态的判定照旧", timeout: 8_000 }).toEqual(want);
});

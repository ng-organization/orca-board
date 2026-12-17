import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER } from "@orca-board/contract";
import type { Browser, Page } from "playwright-core";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { freshLoginUrl, startBoardServer, withServerAndBrowser } from "./board-composer-slash-picker-test-fixture.ts";
import { startOfflineProxy, type OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #574 验收夹具：跟后台断开时的离线提示。
// - 后台是真的（startServer），herdr-core 是假的、单独的会话和临时目录；开头有 3 个 Claude AI（终端 m1:t1、m1:t2、m1:t3），
//   都定位到同一段对话（OFFLINE_574_OWNER_LINE / OFFLINE_574_AI_LINE）。`addAiWhileAway()` 让假核心冒出第 4 个 AI
//   （m1:t4，名字 NEW_AI_NAME），并等到后台自己的 AI 列表里有它，才算「断开期间发生的变化」。
// - 浏览器经 board-offline-proxy-test-fixture.ts 的代理连后台，测试用它掐断事件流、放回来、让后台回 401。
// - 每个页面在打开之前装好 playwright 的时钟（page.clock）：平时照常走，断开后暂停，再按测试要的分钟数往前拨。
// - 离线提示从外面认：页面上看得见的、role="status"（或 <output>）而且字里有「Tailscale」的元素，取最里面那层；
//   整条提示的字就是它的 innerText。
// - 「列表」是 project-list 里的每一行（role="treeitem"）；「发话框」是已有的 composer-textarea 和 composer-send-button。
export const AI_LINE = "OFFLINE_574_AI_LINE";
export const OWNER_LINE = "OFFLINE_574_OWNER_LINE";
export const STARTING_TERMINALS = ["m1:t1", "m1:t2", "m1:t3"] as const;
export const NEW_AI_NAME = "west-ai-joined";
const STARTING_NAMES = ["north-ai", "south-ai", "east-ai"] as const;
const NOTICE_TEXT_MARK = "Tailscale";
const SESSION_ID = "sess-offline-574";

interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface OfflineBoardEnv {
  readonly proxy: OfflineProxy;
  /** Opens a new window (clock installed first), signs in through the proxy and waits for the AI list. */
  readonly openBoard: (options: { readonly viewport: Viewport; readonly locale: "zh-CN" | "en" }) => Promise<Page>;
  /** A 4th AI shows up in herdr-core; resolves once the backend's own AI list has it. */
  readonly addAiWhileAway: () => Promise<void>;
}

function hcTerminal(workDir: string, index: number, name: string): Record<string, unknown> {
  const bornMs = Date.parse("2026-12-14T08:00:00.000Z") + index * 60_000;
  const foreground = { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir };
  return {
    address: `t${String(index + 1)}`, name, labels: {}, parent: null, title: "", state: "live", argv: ["claude"],
    cwd: workDir, pid: process.pid, created_ms: bornMs, status_ms: bornMs + 5_000, turn: 1, reported: true,
    status: { state: "idle", app: "claude-code" }, foreground,
  };
}

// 假核心的终端表放在文件里，每个 `hc connect` 进程每次都现读；订阅事件的那个进程收到 SIGUSR1 时，
// 把表里它还没报过的终端按 `created` 事件推给后台。
function fakeHcScript(listFile: string, pidFile: string): string {
  return [
    "#!/usr/bin/env node",
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'if (process.argv[2] !== "connect") process.exit(2);',
    `const current = () => JSON.parse(readFileSync(${JSON.stringify(listFile)}, "utf8"));`,
    "const reported = new Set();",
    "let seq = 1;",
    'const emit = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");',
    "const answers = {",
    '  "hello": () => ({ core: { id: "offline-574-core", name: "offline-574-host" } }),',
    '  "events.subscribe": () => {',
    "    const terminals = current();",
    "    for (const t of terminals) reported.add(t.address);",
    `    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "    return { seq, terminals };",
    "  },",
    '  "terminal.list": () => ({ terminals: current(), hidden_finished: 0, machines: [] }),',
    '  "machine.list": () => ({ machines: [] }),',
    '  "terminal.read": () => ({ text: "OFFLINE_574_SCREEN", complete: true, how: "screen", why: null }),',
    "};",
    'createInterface({ input: process.stdin }).on("line", (raw) => {',
    '  if (raw.trim() === "") return;',
    "  const req = JSON.parse(raw);",
    "  const make = answers[req.method];",
    "  if (make !== undefined) emit({ id: req.id, result: make() });",
    "});",
    'process.on("SIGUSR1", () => {',
    "  for (const t of current()) {",
    "    if (reported.has(t.address)) continue;",
    "    reported.add(t.address);",
    "    seq += 1;",
    '    emit({ method: "event", params: { seq, type: "created", terminal: t.address, data: t } });',
    "  }",
    "});",
    "",
  ].join("\n");
}

interface FakeCore {
  readonly hcBin: string;
  readonly addTerminal: () => void;
}

function writeFakeCore(rootDir: string): FakeCore {
  const workDir = join(rootDir, "work");
  const listFile = join(rootDir, "hc-terminals.json");
  const pidFile = join(rootDir, "hc-events.pid");
  const starting = STARTING_NAMES.map((name, index) => hcTerminal(workDir, index, name));
  writeFileSync(listFile, JSON.stringify(starting), "utf8");
  const hcBin = join(rootDir, "fake-hc-offline-574");
  writeFileSync(hcBin, fakeHcScript(listFile, pidFile), { encoding: "utf8", mode: 0o755 });
  return {
    hcBin,
    addTerminal: () => {
      writeFileSync(listFile, JSON.stringify([...starting, hcTerminal(workDir, starting.length, NEW_AI_NAME)]), "utf8");
      process.kill(Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10), "SIGUSR1");
    },
  };
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, 50));
  }
}

async function backendListsAgent(server: RunningServer, name: string): Promise<boolean> {
  const res = await fetch(`${server.baseUrl}/api/agents`, {
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  return res.status === 200 && (await res.text()).includes(name);
}

async function openBoardWindow(browser: Browser, server: RunningServer, proxy: OfflineProxy, viewport: Viewport, locale: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { ...viewport }, locale });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.clock.install();
  const login = new URL(await freshLoginUrl(server));
  await page.goto(`${proxy.baseUrl}/${login.hash}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  await page.mouse.move(viewport.width - 1, viewport.height - 1);
  return page;
}

/** Boots the fake core, the real backend, the proxy and a browser, hands them over, then cleans up. */
export async function withOfflineBoard(run: (env: OfflineBoardEnv) => Promise<void>): Promise<void> {
  let core: FakeCore | null = null;
  const boot = async (rootDir: string): Promise<RunningServer> => {
    core = writeFakeCore(rootDir);
    const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
    writeFileSync(convFile, [
      { type: "user", timestamp: "2026-12-14T08:10:01.000Z", message: { content: OWNER_LINE } },
      { type: "assistant", timestamp: "2026-12-14T08:10:02.000Z", message: { content: [{ type: "text", text: AI_LINE }] } },
    ].map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
    return startBoardServer(rootDir, { hcBin: core.hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-board-offline-e2e-574" });
  };
  await withServerAndBrowser("orca-board-offline-574-", boot, async (server, browser) => {
    const proxy = await startOfflineProxy(server.baseUrl);
    try {
      await run({
        proxy,
        openBoard: ({ viewport, locale }) => openBoardWindow(browser, server, proxy, viewport, locale),
        addAiWhileAway: async () => {
          if (core === null) throw new Error("fake core was not started");
          core.addTerminal();
          await waitUntil(() => backendListsAgent(server, NEW_AI_NAME), 5_000, "backend never listed the new AI");
        },
      });
    } finally {
      await proxy.close();
    }
  });
}

/** Clicks the AI's row in the list and waits for its conversation and the composer. */
export async function openAi(page: Page, terminalId: string): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.getByTestId(`agent-open-${terminalId}`).click();
  await page.getByTestId("conversation-view").getByText(AI_LINE).waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
}

async function pageNow(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate("Date.now()"));
}

/** Moves the page clock to `minutes` (plus 2 s) after `cutAt`, firing due timers once. */
export async function advanceOffline(page: Page, cutAt: number, minutes: number): Promise<void> {
  const target = cutAt + minutes * 60_000 + 2_000;
  const now = await pageNow(page);
  if (target > now) await page.clock.fastForward(target - now);
}

/** Cuts the event stream, waits for the board's reconnect attempt (kept waiting), pauses the clock and moves it `minutes` on. Returns the cut time. */
export async function goOffline(page: Page, proxy: OfflineProxy, minutes: number): Promise<number> {
  const cutAt = await pageNow(page);
  proxy.cutEvents();
  await waitUntil(() => proxy.heldEventRequests() > 0, 5_000, "the board never tried to reconnect after its event stream was cut");
  await page.clock.pauseAt(Math.max(await pageNow(page), cutAt) + 100);
  await advanceOffline(page, cutAt, minutes);
  return cutAt;
}

/** Waits until the page has run the work already queued (React renders, posted messages) a few rounds, without waiting on timers. */
export async function settleRendering(page: Page): Promise<void> {
  await page.evaluate(`(async () => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((done) => { const channel = new MessageChannel(); channel.port1.onmessage = () => { done(null); }; channel.port2.postMessage(null); });
    }
  })()`);
}

/** Lets the clock run again and lets the event stream back through. */
export async function goOnline(page: Page, proxy: OfflineProxy): Promise<void> {
  await page.clock.resume();
  proxy.restoreEvents();
}

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() });
const NoticeListSchema = z.array(z.object({ text: z.string(), box: BoxSchema }));
export type OfflineNotice = z.infer<typeof NoticeListSchema>[number];

const NOTICES_JS = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); };
  const found = [...document.querySelectorAll('[role="status"], output')].filter((el) => shown(el) && el.innerText.includes(${JSON.stringify(NOTICE_TEXT_MARK)}));
  return found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
})`;

/** Every offline notice shown on the page right now (normally zero or one). */
export async function readOfflineNotices(page: Page): Promise<readonly OfflineNotice[]> {
  return NoticeListSchema.parse(await page.evaluate(`${NOTICES_JS}().map((el) => {
    const r = el.getBoundingClientRect();
    return { text: el.innerText.replace(/\\s+/g, " ").trim(), box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
  })`));
}

/** The first notice's text, or "" when none is shown. */
export async function readNoticeText(page: Page): Promise<string> {
  return (await readOfflineNotices(page))[0]?.text ?? "";
}

/** True when `text` carries `n` as a number of its own (leading zeros allowed: "7", "07"; not "17" or "70"). */
export function mentionsNumber(text: string, n: number): boolean {
  return new RegExp(`(?:^|\\D)0*${String(n)}(?!\\d)`, "u").test(text);
}

/** Terminal ids of every list row (role="treeitem") shown on the page, sorted. */
export async function visibleTerminalIds(page: Page): Promise<readonly string[]> {
  return z.array(z.string()).parse(await page.evaluate(`[...document.querySelectorAll('[role="treeitem"][data-terminal-id]')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true }); })
    .map((el) => el.getAttribute("data-terminal-id")).sort()`));
}

const CoverageSchema = z.object({ checked: z.number(), problems: z.array(z.string()) });

/** For each visible element matching `selector`: does a notice overlap its box, and is its centre hit by something outside it? */
export async function readCoverage(page: Page, selector: string): Promise<z.infer<typeof CoverageSchema>> {
  return CoverageSchema.parse(await page.evaluate(`(() => {
    const notices = ${NOTICES_JS}().map((el) => el.getBoundingClientRect());
    const targets = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    const problems = [];
    for (const el of targets) {
      const r = el.getBoundingClientRect();
      const name = el.getAttribute("data-testid") ?? el.getAttribute("data-terminal-id") ?? el.tagName;
      for (const n of notices) {
        const w = Math.min(r.right, n.right) - Math.max(r.left, n.left);
        const h = Math.min(r.bottom, n.bottom) - Math.max(r.top, n.top);
        if (w > 0.5 && h > 0.5) problems.push(name + ": overlapped by the notice " + w.toFixed(1) + "x" + h.toFixed(1));
      }
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit === null || !el.contains(hit)) problems.push(name + ": centre covered by " + (hit === null ? "nothing (off screen)" : hit.tagName + "." + String(hit.className)));
    }
    return { checked: targets.length, problems };
  })()`));
}

/** How far the page scrolls sideways (0 when it does not). */
export async function horizontalOverflow(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #432 验收标准 4（窄屏卡头）：原来在集中答页上测的 360px 窄屏卡头（board-question-card-narrow-head），
// 搬到对话页上测，断言照原来的：一台远程电脑（名字 120 字）上的 AI（名字 19 字）在等批准（没装钩子，回终端答），
// 360×800 打开看板、点它那一行进它的对话，对话里它那张问题卡的卡头不横向溢出、AI 名保留可读宽度、长电脑名截断成省略号。

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const LONG_AGENT_NAME = "claude-alpha-worker"; // 19 chars
const LONG_MACHINE_NAME = "remote-build-cluster-".padEnd(120, "x");
const NARROW_VIEWPORT = { width: 360, height: 800 } as const;
const MIN_AGENT_VISIBLE_WIDTH_PX = 48;
const TOLERANCE_PX = 1;

function fakeHcResults(projectDir: string): Record<string, unknown> {
  const askedMs = Date.parse("2026-12-07T10:00:00.000Z");
  const machines = [{
    id: "remote-long-1", name: LONG_MACHINE_NAME, host: "remote.example.invalid", target: "x86_64-unknown-linux-gnu",
    state: "connected", session: "remote-sess-1", version: "1.0.0",
  }];
  const terminals = [{
    address: `${LONG_MACHINE_NAME}/t1`, name: LONG_AGENT_NAME, cwd: projectDir, labels: {}, parent: null, argv: ["claude"],
    state: "live", title: "", turn: 1, reported: true, created_ms: askedMs - 600_000, status_ms: askedMs,
    status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Waiting approval" },
    pid: 310, foreground: { pid: 310, name: "claude", argv: ["claude"], cwd: projectDir },
  }];
  return {
    hello: { core: { id: "local-core", name: "local-host" } },
    "events.subscribe": { seq: 1, terminals },
    "terminal.list": { terminals, hidden_finished: 0, machines },
    "machine.list": { machines },
    "terminal.read": { text: "LONG_NAME_PROMPT\nAllow?", complete: true, how: "screen", why: null },
  };
}

// A fake `hc connect`: answers the calls above at once and every other call with "method not found".
function writeFakeHc(rootDir: string): string {
  const projectDir = join(rootDir, "proj-narrow");
  mkdirSync(projectDir, { recursive: true });
  const bin = join(rootDir, "fake-hc-narrow-head-432");
  writeFileSync(bin, [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    `const results = ${JSON.stringify(fakeHcResults(projectDir))};`,
    "if (process.argv[2] !== 'connect') process.exit(2);",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  const call = line.trim() === '' ? null : JSON.parse(line);",
    "  if (call === null || call.id === undefined) return;",
    "  const body = Object.hasOwn(results, call.method)",
    "    ? { result: results[call.method] }",
    "    : { error: { code: -32601, message: 'method not found' } };",
    "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...body }) + '\\n');",
    "});",
    "",
  ].join("\n"), { encoding: "utf8", mode: 0o755 });
  return bin;
}


const NarrowHeadSchema = z.object({
  htmlOverflowPx: z.number(),
  headScrollWidth: z.number(),
  headClientWidth: z.number(),
  headRight: z.number(),
  cardInnerRight: z.number(),
  agentWidth: z.number(),
  machineOverflowing: z.boolean(),
  machineTextOverflow: z.string(),
  machineTitle: z.string().nullable(),
  machineText: z.string(),
  lowestTop: z.number(),
  highestBottom: z.number(),
});

const MEASURE_SCRIPT = `(() => {
  const card = document.querySelector('[data-testid="conversation-view"] [data-testid^="question-card-"]');
  const head = card?.querySelector(".question-card-header");
  const agent = head?.querySelector(".question-agent-label");
  const machine = head?.querySelector(".machine-tag");
  if (!(card instanceof HTMLElement) || !(head instanceof HTMLElement) || !(agent instanceof HTMLElement) || !(machine instanceof HTMLElement)) {
    throw new Error("missing card head elements on the conversation page");
  }
  const cardStyle = getComputedStyle(card);
  const cardRect = card.getBoundingClientRect();
  const childRects = Array.from(head.children).map((el) => el.getBoundingClientRect());
  return {
    htmlOverflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    headScrollWidth: head.scrollWidth,
    headClientWidth: head.clientWidth,
    headRight: head.getBoundingClientRect().right,
    cardInnerRight: cardRect.right - (Number.parseFloat(cardStyle.borderRightWidth) || 0) - (Number.parseFloat(cardStyle.paddingRight) || 0),
    agentWidth: agent.getBoundingClientRect().width,
    machineOverflowing: machine.scrollWidth > machine.clientWidth,
    machineTextOverflow: getComputedStyle(machine).textOverflow,
    machineTitle: machine.getAttribute("title"),
    machineText: machine.textContent ?? "",
    lowestTop: Math.max(...childRects.map((r) => r.top)),
    highestBottom: Math.min(...childRects.map((r) => r.bottom)),
  };
})()`;

async function openCardInConversation(browser: Browser, server: RunningServer, locale: "zh-CN" | "en"): Promise<Page> {
  const context = await browser.newContext({ viewport: NARROW_VIEWPORT, locale });
  context.setDefaultTimeout(8_000);
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
  await expandCollapsedProjects(page);
  await page.locator('[data-testid^="agent-open-"]').filter({ visible: true }).first().click();
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name: LONG_AGENT_NAME, exact: true }).waitFor({ state: "visible" });
  await view.locator('[data-testid^="question-card-"]').first().waitFor({ state: "visible" });
  return page;
}

async function withNarrowBoard(run: (browser: Browser, server: RunningServer) => Promise<void>): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-narrow-head-432-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    const distDir = join(rootDir, "board-dist");
    await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const env = {
      ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeFakeHc(rootDir), HC_SESSION: "isolated-board-narrow-head-432",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
    };
    server = await bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, now }));
    browser = await chromium.launch({
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
      headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
    });
    await run(browser, server);
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

it("#432 验收标准 4（窄屏卡头，原在集中答页上测）：360px 窄屏、长 AI 名与 120 字电脑名，对话页里的问题卡卡头不横向溢出、AI 名保留可读宽度、长电脑名截断成省略号", async () => {
  await withNarrowBoard(async (browser, server) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const page = await openCardInConversation(browser, server, locale);
      const m = NarrowHeadSchema.parse(await page.evaluate(MEASURE_SCRIPT));
      expect(m.htmlOverflowPx, `${locale} 页面不横向溢出`).toBeLessThanOrEqual(TOLERANCE_PX);
      expect(m.headScrollWidth, `${locale} 卡头内容不超出自身宽度`).toBeLessThanOrEqual(m.headClientWidth + TOLERANCE_PX);
      expect(m.headRight, `${locale} 卡头不超出卡片内容右沿`).toBeLessThanOrEqual(m.cardInnerRight + TOLERANCE_PX);
      expect(m.lowestTop, `${locale} 卡头元素同一行对齐`).toBeLessThan(m.highestBottom);
      expect(m.agentWidth, `${locale} AI 名保留可见宽度 >= ${String(MIN_AGENT_VISIBLE_WIDTH_PX)}px`).toBeGreaterThanOrEqual(MIN_AGENT_VISIBLE_WIDTH_PX);
      expect(m.machineOverflowing, `${locale} 长电脑名发生省略截断`).toBe(true);
      expect(m.machineTextOverflow, `${locale} 长电脑名启用省略号`).toBe("ellipsis");
      expect(m.machineTitle, `${locale} 截断电脑名提供完整 title`).toBe(LONG_MACHINE_NAME);
      expect(m.machineText, `${locale} 截断电脑名保留完整读屏文字`).toBe(LONG_MACHINE_NAME);
      await page.context().close();
    }
  });
});

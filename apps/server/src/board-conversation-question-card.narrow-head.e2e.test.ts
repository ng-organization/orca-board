import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./testing/fake-herdr-server.ts";

// #432 验收标准 4（窄屏布局，按 #654 U18 同步）：
// 一台远程电脑（名字 120 字）上的 AI（名字 19 字）处于等登录状态，360×800 窄屏打开它的对话页，
// 验证对话流不再放旧问题卡，页头与底部登录锁住框均不横向溢出，长电脑名在底部锁住说明中正常折行且原因与终端按钮上下叠排。

const LONG_AGENT_NAME = "claude-alpha-worker";
const LONG_MACHINE_NAME = "remote-build-cluster-".padEnd(120, "x");
const NARROW_VIEWPORT = { width: 360, height: 800 } as const;
const MIN_AGENT_VISIBLE_WIDTH_PX = 48;
const TOLERANCE_PX = 1;

async function startNarrowFakeHc(rootDir: string): Promise<FakeHerdrServerHandle> {
  const projectDir = join(rootDir, "proj-narrow");
  mkdirSync(projectDir, { recursive: true });
  const askedMs = Date.parse("2026-12-07T10:00:00.000Z");
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    machines: [{ id: "remote-long-1", name: LONG_MACHINE_NAME, state: "connected", session: "remote-sess-1" }],
    terminals: [{
      address: `${LONG_MACHINE_NAME}/t1`, name: LONG_AGENT_NAME, cwd: projectDir, labels: {}, parent: null, argv: ["claude"],
      state: "live", turn: 1, reported: true, createdMs: askedMs - 600_000, statusMs: askedMs,
      screen: "LONG_NAME_PROMPT\nAllow?",
      status: { state: "blocked", kind: "auth", app: "claude-code", msg: "Waiting login" },
      pid: 310, foreground: { pid: 310, name: "claude", argv: ["claude"], cwd: projectDir },
    }],
  });
}

const NarrowLoginLockSchema = z.object({
  htmlOverflowPx: z.number(),
  questionCardCount: z.number(),
  composerTextareaCount: z.number(),
  headerScrollWidth: z.number(),
  headerClientWidth: z.number(),
  agentWidth: z.number(),
  lockScrollWidth: z.number(),
  lockClientWidth: z.number(),
  lockLeft: z.number(),
  lockRight: z.number(),
  noticeText: z.string(),
  noticeBottom: z.number(),
  reasonText: z.string(),
  reasonTop: z.number(),
  reasonBottom: z.number(),
  buttonTop: z.number(),
});

const MEASURE_SCRIPT = `(() => {
  const view = document.querySelector('[data-testid="conversation-view"]');
  const header = view?.querySelector("header");
  const agent = header?.querySelector("h2");
  const lock = view?.querySelector('[data-testid="composer-lock-banner"]');
  const paragraphs = lock ? Array.from(lock.querySelectorAll("p")) : [];
  const button = lock?.querySelector("button");
  if (!(view instanceof HTMLElement) || !(header instanceof HTMLElement) || !(agent instanceof HTMLElement) || !(lock instanceof HTMLElement) || paragraphs.length < 2 || !(button instanceof HTMLElement)) {
    throw new Error("missing conversation header or login lock banner elements on the conversation page");
  }
  const [notice, reason] = paragraphs;
  const lockRect = lock.getBoundingClientRect();
  return {
    htmlOverflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    questionCardCount: view.querySelectorAll('[data-testid^="question-card-"]').length,
    composerTextareaCount: view.querySelectorAll('[data-testid="composer-textarea"]').length,
    headerScrollWidth: header.scrollWidth,
    headerClientWidth: header.clientWidth,
    agentWidth: agent.getBoundingClientRect().width,
    lockScrollWidth: lock.scrollWidth,
    lockClientWidth: lock.clientWidth,
    lockLeft: lockRect.left,
    lockRight: lockRect.right,
    noticeText: notice.textContent?.trim() ?? "",
    noticeBottom: notice.getBoundingClientRect().bottom,
    reasonText: reason.textContent?.trim() ?? "",
    reasonTop: reason.getBoundingClientRect().top,
    reasonBottom: reason.getBoundingClientRect().bottom,
    buttonTop: button.getBoundingClientRect().top,
  };
})()`;

async function withLoginConversation(server: RunningServer, locale: "zh-CN" | "en", fn: (page: Page) => Promise<void>): Promise<void> {
  await withBoardBrowserContext({ viewport: NARROW_VIEWPORT, locale }, async (context) => {
    context.setDefaultTimeout(8_000);
    const page = await context.newPage();
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
    await expandCollapsedProjects(page);
    await page.locator('[data-testid^="agent-open-"]').filter({ visible: true }).first().click();
    const view = page.getByTestId("conversation-view");
    await view.getByRole("heading", { name: LONG_AGENT_NAME, exact: true }).waitFor({ state: "visible" });
    await view.getByTestId("composer-lock-banner").waitFor({ state: "visible" });
    await fn(page);
  });
}

async function withNarrowBoard(run: (server: RunningServer) => Promise<void>): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-narrow-head-432-"));
  const dist = await resolvePrebuiltBoardDist();
  let server: RunningServer | null = null;
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  try {
    fakeHerdr = await startNarrowFakeHc(rootDir);
    const env = {
      ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fakeHerdr.hcBin, HC_SESSION: "isolated-board-narrow-head-432",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
    };
    server = await bootWithBoardClock((now) => startServer({ boardDistDir: dist.distDir, configOptions: { env }, now }));
    await run(server);
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    await dist.cleanup();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

it("#432 验收标准 4（按 #654 U18 同步）：360px 窄屏、长 AI 名与 120 字电脑名，对话页页头与底部登录锁住区均不横向溢出、长电脑名正常折行展示且无旧登录卡", async () => {
  await withNarrowBoard(async (server) => {
    for (const locale of ["zh-CN", "en"] as const) {
      await withLoginConversation(server, locale, async (page) => {
        const m = NarrowLoginLockSchema.parse(await page.evaluate(MEASURE_SCRIPT));
        expect(m.questionCardCount, `${locale} 对话流内无旧问题卡`).toBe(0);
        expect(m.composerTextareaCount, `${locale} 锁住时不渲染输入框`).toBe(0);
        expect(m.htmlOverflowPx, `${locale} 页面不横向溢出`).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(m.headerScrollWidth, `${locale} 页头内容不超出自身宽度`).toBeLessThanOrEqual(m.headerClientWidth + TOLERANCE_PX);
        expect(m.agentWidth, `${locale} AI 名保留可见宽度 >= ${String(MIN_AGENT_VISIBLE_WIDTH_PX)}px`).toBeGreaterThanOrEqual(MIN_AGENT_VISIBLE_WIDTH_PX);
        expect(m.lockScrollWidth, `${locale} 底部登录锁住框不超出自身宽度`).toBeLessThanOrEqual(m.lockClientWidth + TOLERANCE_PX);
        expect(m.lockLeft, `${locale} 底部登录锁住框左沿在视口内`).toBeGreaterThanOrEqual(0);
        expect(m.lockRight, `${locale} 底部登录锁住框右沿不超出 360px 视口`).toBeLessThanOrEqual(NARROW_VIEWPORT.width + TOLERANCE_PX);
        expect(m.noticeText, `${locale} 登录说明含完整 120 字电脑名`).toContain(LONG_MACHINE_NAME);
        expect(m.reasonText, `${locale} 次行显示登录原因原文`).toBe("Waiting login");
        expect(m.reasonTop, `${locale} 次行原因排在主句下方`).toBeGreaterThanOrEqual(m.noticeBottom - 2);
        expect(m.buttonTop, `${locale} 终端按钮排在原因下方`).toBeGreaterThanOrEqual(m.reasonBottom - 2);
      });
    }
  });
});

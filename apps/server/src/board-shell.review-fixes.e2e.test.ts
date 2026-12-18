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
import { HerdrCoreTap, type AgentLook } from "./board-live-terminal-tap-test-fixture.ts";
import {
  boxOf,
  readLeftColumnBox,
  withShellBoard,
  type Box,
  type ShellTerminal,
} from "./board-shell-test-fixture.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { startServer, type RunningServer } from "./index.ts";
import { FakeHerdrCore } from "./terminal-screen-stream-core-test-fixture.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const LONG_NAME = "shell-topbar-detail-header-long-name-398";
const EMPTY_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

function boxesOverlap(a: Box, b: Box): boolean {
  return a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
}

async function readDocumentOverflow(page: Page): Promise<{ readonly scrollWidth: number; readonly clientWidth: number }> {
  const raw: unknown = await page.evaluate(
    "({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })",
  );
  return z.object({ scrollWidth: z.number(), clientWidth: z.number() }).parse(raw);
}

it("#398 审查 1 叫停确认条：390/1024/1280 宽下点叫停后确认条完整在视口且不被裁切，AI 名字仍可见", async () => {
  const terminals: readonly ShellTerminal[] = [
    { address: "t1", name: LONG_NAME, project: "alpha-repo", status: "working" },
    { address: "t2", name: "alpha-idle", project: "alpha-repo", status: "idle" },
  ];
  const viewports = [
    { width: 390, height: 844 },
    { width: 1024, height: 768 },
    { width: 1280, height: 800 },
  ] as const;

  await withShellBoard(terminals, async ({ openBoard }) => {
    for (const viewport of viewports) {
      const label = `${String(viewport.width)}×${String(viewport.height)}`;
      const page = await openBoard({ viewport, locale: "zh-CN" });
      await expandCollapsedProjects(page);
      await page
        .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
        .filter({ visible: true })
        .first()
        .getByText(LONG_NAME, { exact: true })
        .first()
        .click();
      await page.getByTestId("stop-agent-button").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("stop-agent-button").click();
      await page.getByTestId("stop-confirm-dialog").waitFor({ state: "visible", timeout: 3_000 });

      const dialogBox = await boxOf(page.getByTestId("stop-confirm-dialog"));
      const confirmBox = await boxOf(page.getByTestId("stop-confirm-button"));
      const cancelBox = await boxOf(page.getByTestId("stop-cancel-button"));
      const titleBox = await boxOf(page.getByTestId("conversation-view").locator("header h2"));

      expect(titleBox.width, `${label}：AI 名字仍看得见（宽度不为 0）`).toBeGreaterThan(10);
      expect(dialogBox.left, `${label}：确认弹窗左沿在视口内`).toBeGreaterThanOrEqual(-0.5);
      expect(dialogBox.right, `${label}：确认弹窗右沿在视口内不被裁切`).toBeLessThanOrEqual(viewport.width + 0.5);
      expect(dialogBox.top, `${label}：确认弹窗上沿在视口内`).toBeGreaterThanOrEqual(-0.5);
      expect(dialogBox.bottom, `${label}：确认弹窗下沿在视口内`).toBeLessThanOrEqual(viewport.height + 0.5);
      expect(confirmBox.left, `${label}：确认按钮左沿在视口内`).toBeGreaterThanOrEqual(-0.5);
      expect(confirmBox.right, `${label}：确认按钮右沿在视口内`).toBeLessThanOrEqual(viewport.width + 0.5);
      expect(confirmBox.bottom, `${label}：确认按钮下沿在视口内`).toBeLessThanOrEqual(viewport.height + 0.5);
      expect(cancelBox.left, `${label}：取消按钮左沿在视口内`).toBeGreaterThanOrEqual(-0.5);
      expect(cancelBox.right, `${label}：取消按钮右沿在视口内`).toBeLessThanOrEqual(viewport.width + 0.5);

      const overflow = await readDocumentOverflow(page);
      expect(overflow.scrollWidth, `${label}：页面不横向溢出`).toBeLessThanOrEqual(overflow.clientWidth);
      await page.context().close();
    }
  });
});

function writeRelay(dir: string, port: number): string {
  const path = join(dir, "hc-relay");
  const body = `import { connect } from "node:net"; const s = connect(${String(port)}, "127.0.0.1"); process.stdin.pipe(s); s.pipe(process.stdout);`
    + ' s.on("error", () => process.exit(1)); s.on("close", () => process.exit(0)); process.stdin.on("end", () => s.end());';
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, { encoding: "utf8", mode: 0o755 });
  return path;
}

interface RemountCheckResult {
  readonly draftBeforeExit: string;
  readonly markedBeforeExit: boolean;
  readonly lockBannerVisible: boolean;
  readonly textareaCount: number;
  readonly sameConversationView: boolean;
  readonly sameMessageComposer: boolean;
}

async function runExitWithoutRemountProbe(page: Page, core: FakeHerdrCore, address: string): Promise<RemountCheckResult> {
  const textarea = page.getByTestId("composer-textarea");
  await textarea.waitFor({ state: "visible", timeout: 5_000 });
  await textarea.fill("unsent draft text");
  const draftBeforeExit = await textarea.inputValue();
  const markedBeforeExit = z.boolean().parse(await page.evaluate(`(() => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const composer = document.querySelector('[data-testid="message-composer"]');
    globalThis[Symbol.for("orcaRemountProbe398")] = { view, composer };
    return view !== null && composer !== null;
  })()`));

  core.exit(address, 0);
  await page.getByTestId("conversation-view").getByTestId("agent-exited-notice").waitFor({ state: "visible", timeout: 8_000 });
  await page.getByTestId("composer-lock-banner").waitFor({ state: "visible", timeout: 5_000 });
  const lockBannerVisible = await page.getByTestId("composer-lock-banner").isVisible();
  const textareaCount = await textarea.count();
  const identity = z.object({ sameConversationView: z.boolean(), sameMessageComposer: z.boolean() }).parse(
    await page.evaluate(`(() => {
      const saved = globalThis[Symbol.for("orcaRemountProbe398")];
      const view = document.querySelector('[data-testid="conversation-view"]');
      const composer = document.querySelector('[data-testid="message-composer"]');
      return {
        sameConversationView: Boolean(saved && view !== null && saved.view === view),
        sameMessageComposer: Boolean(saved && composer !== null && saved.composer === composer),
      };
    })()`),
  );
  return { draftBeforeExit, markedBeforeExit, lockBannerVisible, textareaCount, ...identity };
}

it("#398 审查 3 详情防重挂：详情开着时唯一的 AI 退出使项目列表变空，详情与发话框不卸载重挂且切换为只读锁定说明", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-shell-remount-"));
  const workDir = join(dir, "alpha-repo");
  mkdirSync(workDir, { recursive: true });
  const distDir = join(dir, "board-dist");
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  let core: FakeHerdrCore | null = null;
  let tap: HerdrCoreTap | null = null;

  try {
    await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const solo = { address: "t1", name: "solo-claude", cols: 100, rows: 30 } as const;
    core = await FakeHerdrCore.start(workDir, [solo]);
    const looks = new Map<string, AgentLook>([[solo.address, { pid: 4102, app: "claude-code", command: "claude" }]]);
    tap = await HerdrCoreTap.start(core.port, looks);
    const relayBin = writeRelay(dir, tap.port);
    server = await bootWithBoardClock((now) => startServer({
      boardDistDir: distDir, now, sessionLocator: EMPTY_SESSION,
      configOptions: {
        env: {
          ORCA_HOME: join(dir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: relayBin,
          HC_SESSION: "isolated-board-shell-remount-398", XDG_RUNTIME_DIR: join(dir, "xdg-rt"), XDG_DATA_HOME: join(dir, "xdg-data"),
        },
        homeDir: "/home/dev",
      },
    }));
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
    const page = await context.newPage();
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.getByTestId("sidebar-project-list").waitFor({ state: "visible", timeout: 8_000 });
    await expandCollapsedProjects(page);
    await page.getByTestId("sidebar-project-list").getByText(solo.name, { exact: true }).first().click();

    const res = await runExitWithoutRemountProbe(page, core, solo.address);
    expect(res.draftBeforeExit, "退出前草稿已写入发话框").toBe("unsent draft text");
    expect(res.markedBeforeExit, "退出前已标记 conversation-view 与 message-composer 节点引用").toBe(true);
    expect(res.lockBannerVisible, "唯一的 AI 退出后底部切换为只读锁定说明").toBe(true);
    expect(res.textareaCount, "唯一的 AI 退出后不再渲染输入框").toBe(0);
    expect(res.sameConversationView, "项目列表变空后 conversation-view 仍为同一 DOM 节点实例").toBe(true);
    expect(res.sameMessageComposer, "项目列表变空后 message-composer 仍为同一 DOM 节点实例").toBe(true);
    await context.close();
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    if (tap !== null) await tap.close();
    if (core !== null) await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("#398 审查 4 吸顶报错条：滚到底后全局报错条不盖住左栏和左栏头尾入口", async () => {
  const manyIdle: readonly ShellTerminal[] = [...Array(32).keys()].map((i) => ({
    address: `t${String(i + 10)}`,
    name: `gamma-idle-${String(i).padStart(2, "0")}`,
    project: "gamma-repo",
    status: "idle" as const,
  }));
  const terminals: readonly ShellTerminal[] = [
    { address: "t1", name: "alpha-replied", project: "alpha-repo", status: "done" },
    ...manyIdle,
  ];

  await withShellBoard(terminals, async ({ openBoard }) => {
    const page = await openBoard({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
    await page.route(/\/agents\/[^/]+\/read$/u, (route) => route.abort());
    await expandCollapsedProjects(page);
    await page.getByTestId("sidebar-project-list").getByText("alpha-replied", { exact: true }).first().click();
    await page.getByTestId("error-banner").waitFor({ state: "visible", timeout: 5_000 });
    await page.evaluate(`(() => {
      for (const el of document.querySelectorAll("*")) {
        if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
      }
      window.scrollTo(0, document.scrollingElement?.scrollHeight ?? 0);
    })()`);

    const bannerBox = await boxOf(page.getByTestId("error-banner"));
    const columnBox = await readLeftColumnBox(page);
    expect(columnBox, "左栏在").not.toBeNull();
    if (columnBox === null) throw new Error("unreachable");
    expect(boxesOverlap(bannerBox, columnBox), "吸顶报错条不能与左栏重叠").toBe(false);

    for (const locator of [
      page.getByTestId("sidebar-header").filter({ visible: true }),
      page.getByTestId("devices-open-button").filter({ visible: true }),
      page.getByTestId("locale-toggle").filter({ visible: true }),
    ]) {
      const itemBox = await boxOf(locator);
      expect(boxesOverlap(bannerBox, itemBox), "吸顶报错条不能盖住左栏头尾元素").toBe(false);
    }
    await page.context().close();
  });
});

it("#398 审查 5 窄屏列表头与底部入口：320–360 宽中英文都不横向溢出且入口按钮全在视口内", async () => {
  const terminals: readonly ShellTerminal[] = [
    { address: "t1", name: "alpha-working", project: "alpha-repo", status: "working" },
  ];
  const cases = [
    { width: 320, height: 640, locale: "zh-CN" as const, title: "对话" },
    { width: 320, height: 640, locale: "en" as const, title: "Conversations" },
    { width: 360, height: 640, locale: "zh-CN" as const, title: "对话" },
  ] as const;

  await withShellBoard(terminals, async ({ openBoard }) => {
    for (const c of cases) {
      const page = await openBoard({ viewport: { width: c.width, height: c.height }, locale: c.locale });

      const overflow = await readDocumentOverflow(page);
      expect(overflow.scrollWidth, `${String(c.width)}px ${c.locale}：页面不横向溢出`).toBeLessThanOrEqual(overflow.clientWidth);
      for (const locator of [
        page.getByTestId("sidebar-header").getByText(c.title, { exact: true }),
        page.getByTestId("devices-open-button").filter({ visible: true }),
        page.getByTestId("locale-toggle").filter({ visible: true }),
      ]) {
        const box = await boxOf(locator);
        expect(box.left, `${String(c.width)}px ${c.locale}：元素不超出左沿`).toBeGreaterThanOrEqual(-0.5);
        expect(box.right, `${String(c.width)}px ${c.locale}：元素不超出右沿`).toBeLessThanOrEqual(c.width + 0.5);
      }
      await page.context().close();
    }
  });
});

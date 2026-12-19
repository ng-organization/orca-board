import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Locator, type Page } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { HerdrStatus } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// #323 3（行高口径按决定第 78、81、83 条更新）：按 1280×800 打开看板，展开项目卡并选中一项后左栏 aside.board-sidebar 里：
// 单行终端（普通终端行与无第二行说明的空着 AI 行）高度不超过 44px；带第二行活动说明或未知提示的 AI 行高度受控不超过 64px；
// 正文 body 的字号就是 --font-size-body，且不大于 13px。
const MAX_SINGLE_LINE_ROW_HEIGHT_PX = 44;
const MAX_TWO_LINE_ROW_HEIGHT_PX = 64;
const MAX_BODY_FONT_PX = 13;
const AI_ROW_COUNT = 6;
const PLAIN_ROW_COUNT = 2;
const tempDirs: string[] = [];
const fakeHerdrHandles: FakeHerdrServerHandle[] = [];

const EMPTY_SESSION_LOCATOR: SessionLocatorPort = {
  locate: () => Promise.resolve({ kind: "empty" }),
};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildTerminals(workDir: string): readonly FakeHerdrTerminalSpec[] {
  const createdMs = Date.parse("2026-12-09T09:00:00.000Z");
  const base = (address: string, name: string, offset: number): FakeHerdrTerminalSpec => ({
    address, name, labels: {}, cwd: workDir, state: "live", createdMs: createdMs + offset,
    statusMs: createdMs + offset + 60_000, turn: 1, reported: true, pid: 300 + offset, screen: "DENSE_ROWS_SCREEN",
  });
  const ai = (address: string, name: string, offset: number, cmd: string, status: HerdrStatus | null): FakeHerdrTerminalSpec => ({
    ...base(address, name, offset), argv: [cmd], status,
    foreground: { pid: 400 + offset, name: cmd, argv: [cmd], cwd: workDir },
  });
  return [
    ai("t1", "claude-working", 1, "claude", { state: "working", app: "claude-code", msg: "Running the board unit tests before asking for review" }),
    ai("t2", "agy-waiting", 2, "agy", { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve deploy to staging" }),
    ai("t3", "claude-reply", 3, "claude", { state: "done", app: "claude-code", msg: "Patch ready for review" }),
    ai("t4", "codex-error", 4, "codex", { state: "error", app: "codex", msg: "Request failed, will retry" }),
    ai("t5", "claude-idle", 5, "claude", { state: "idle", app: "claude-code" }),
    { ...ai("t6", "claude-unreported", 6, "claude", null), reported: false, turn: 0 },
    { ...base("t7", "dev-shell", 7), argv: ["zsh"], status: null, reported: false, turn: 0,
      foreground: { pid: 507, name: "/usr/bin/htop", argv: ["htop"], cwd: workDir } },
    { ...base("t8", "build-log", 8), argv: ["bash"], status: null, reported: false, turn: 0,
      foreground: { pid: 508, name: "tail", argv: ["tail", "-f", "build.log"], cwd: workDir } },
  ];
}

async function startDenseBoard(distDir: string): Promise<RunningServer> {
  const rootDir = makeTempDir("orca-board-dense-rows-e2e-");
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const fakeHerdr = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    framed: true,
    terminals: buildTerminals(workDir),
    initialAttachOutput: () => "DENSE_ROWS_SCREEN\r\n",
  });
  fakeHerdrHandles.push(fakeHerdr);
  return bootWithBoardClock((now) => startServer({
    boardDistDir: distDir, now,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: fakeHerdr.hcBin,
        HC_SESSION: "isolated-board-dense-rows-e2e-323",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: EMPTY_SESSION_LOCATOR,
  }));
}


interface RowHeight {
  readonly row: string;
  readonly height: number;
}

async function measureRows(sidebar: Locator, selector: string): Promise<RowHeight[]> {
  const rows = sidebar.locator(selector);
  const heights: RowHeight[] = [];
  for (let i = 0; i < (await rows.count()); i += 1) {
    const row = rows.nth(i);
    const box = await row.boundingBox();
    heights.push({ row: (await row.getAttribute("data-testid")) ?? `${selector}#${String(i)}`, height: box?.height ?? Number.NaN });
  }
  return heights;
}

async function expandPlainTerminals(sidebar: Locator): Promise<void> {
  const toggles = sidebar.locator('[data-testid^="plain-terminals-toggle-"]');
  for (let i = 0; i < (await toggles.count()); i += 1) {
    if ((await toggles.nth(i).getAttribute("aria-expanded")) !== "true") await toggles.nth(i).click();
  }
  await sidebar.locator('[data-testid^="plain-terminal-row-"]').first().waitFor({ state: "visible" });
}

const FontProbeSchema = z.object({ token: z.string(), tokenPx: z.number(), bodyPx: z.number() });

async function readBodyFont(page: Page): Promise<z.infer<typeof FontProbeSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const token = getComputedStyle(document.documentElement).getPropertyValue("--text-caption").trim();
    const probe = document.createElement("span");
    probe.style.fontSize = "var(--text-caption)";
    document.documentElement.appendChild(probe);
    const tokenPx = Number.parseFloat(getComputedStyle(probe).fontSize);
    probe.remove();
    return { token, tokenPx, bodyPx: Number.parseFloat(getComputedStyle(document.body).fontSize) };
  })()`);
  return FontProbeSchema.parse(raw);
}

async function measureSidebar(page: Page): Promise<{ readonly ai: RowHeight[]; readonly plain: RowHeight[] }> {
  const sidebar = page.locator("aside.board-sidebar");
  await sidebar.waitFor({ state: "visible" });
  await expandPlainTerminals(sidebar);
  return {
    ai: await measureRows(sidebar, '[data-testid^="agent-row-"]'),
    plain: await measureRows(sidebar, '[data-testid^="plain-terminal-row-"]'),
  };
}

afterEach(async () => {
  while (fakeHerdrHandles.length > 0) await fakeHerdrHandles.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("#323 3（决定第 78、81、83 条）1280×800 打开看板：单行终端高度 <= 44px、双行活动说明 AI 行高度 <= 64px；body 字号用 --text-caption 且 <= 13px", async () => {
  const dist = await resolvePrebuiltBoardDist();
  let server: RunningServer | null = null;
  try {
    const runningServer = await startDenseBoard(dist.distDir);
    server = runningServer;
    const code = await mintBoardPairingCode(runningServer);
    await withBoardBrowserContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" }, async (context) => {
      const page = await context.newPage();
      await page.goto(`${runningServer.baseUrl}/#code=${encodeURIComponent(code)}`);
      const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
      await list.waitFor({ state: "visible" });
      const projectToggle = list.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
      if ((await projectToggle.count()) > 0) await projectToggle.click();

      await list.getByRole("button", { name: "打开 claude-working 的对话" }).click();
      const withConversationOpen = await measureSidebar(page);
      await page.locator('aside.board-sidebar [data-testid^="plain-terminal-row-"] button.plain-terminal-row').first().click();
      await page.getByTestId("terminal-live-screen").filter({ hasText: "DENSE_ROWS_SCREEN" }).waitFor({ state: "visible" });
      const withTerminalOpen = await measureSidebar(page);
      const font = await readBodyFont(page);

      expect([withConversationOpen.ai.length, withConversationOpen.plain.length]).toEqual([AI_ROW_COUNT, PLAIN_ROW_COUNT]);
      const tooTallSingle = [withConversationOpen, withTerminalOpen]
        .flatMap((m) => [...m.plain, ...m.ai.filter((r) => r.row.endsWith("t5"))])
        .filter((r) => !(r.height <= MAX_SINGLE_LINE_ROW_HEIGHT_PX));
      const tooTallTwoLine = [withConversationOpen, withTerminalOpen]
        .flatMap((m) => m.ai)
        .filter((r) => !(r.height <= MAX_TWO_LINE_ROW_HEIGHT_PX));
      expect.soft(tooTallSingle, `单行高度应不超过 ${String(MAX_SINGLE_LINE_ROW_HEIGHT_PX)}px`).toEqual([]);
      expect.soft(tooTallTwoLine, `双行活动行高度应不超过 ${String(MAX_TWO_LINE_ROW_HEIGHT_PX)}px`).toEqual([]);
      expect.soft(font.token, "取值表里要有 --text-caption").not.toBe("");
      expect.soft(font.bodyPx, "body 的字号应等于 --text-caption").toBe(font.tokenPx);
      expect.soft(font.bodyPx, "body 字号应不大于 13px").toBeLessThanOrEqual(MAX_BODY_FONT_PX);
    });
  } finally {
    if (server !== null) await server.stop();
    await dist.cleanup();
  }
});

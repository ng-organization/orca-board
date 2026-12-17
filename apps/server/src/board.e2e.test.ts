import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterEach, expect, it } from "vitest";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer } from "./index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_DIR = resolve(REPO_ROOT, "apps/board");
const DEFAULT_BOARD_DIST = resolve(BOARD_DIR, "dist");
const tempDirs: string[] = [];
let removeDefaultDistAfterTest = false;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveChromiumExecutable(): string {
  return resolveBoardBrowserExecutable({
    bundledExecutablePath: chromium.executablePath(),
  });
}

function buildFakeTerminals(alphaDir: string, zebraDir: string) {
  return [
    {
      address: "t1",
      name: "claude-reply",
      labels: {},
      argv: ["claude"],
      cwd: alphaDir,
      state: "live",
      created_ms: Date.parse("2026-12-06T10:00:00.000Z"),
      title: "",
      turn: 1,
      reported: true,
      status: { state: "done", app: "claude-code", msg: "Patch ready for review" },
      status_ms: Date.parse("2026-12-06T10:05:00.000Z"),
      foreground: null,
    },
    {
      address: "t2",
      name: "agy-wait",
      labels: {},
      argv: ["agy"],
      cwd: zebraDir,
      state: "live",
      created_ms: Date.parse("2026-12-06T10:01:00.000Z"),
      title: "",
      turn: 1,
      reported: true,
      status: { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve test run" },
      status_ms: Date.parse("2026-12-06T10:02:00.000Z"),
      foreground: null,
    },
  ];
}

function writeFakeHcScript(params: {
  readonly dir: string;
  readonly alphaDir: string;
  readonly zebraDir: string;
  readonly sessionDumpFile: string;
  readonly pidFile: string;
}): string {
  const binPath = join(params.dir, "fake-hc");
  const terminals = buildFakeTerminals(params.alphaDir, params.zebraDir);
  const script = [
    "#!/usr/bin/env node",
    'import { writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    `writeFileSync(${JSON.stringify(params.sessionDumpFile)}, process.env.HC_SESSION ?? "", "utf8");`,
    `const terminals = ${JSON.stringify(terminals)};`,
    "let subscribed = false;",
    "const rl = createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  if (!line.trim() || subscribed) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'events.subscribe') {",
    "    subscribed = true;",
    `    writeFileSync(${JSON.stringify(params.pidFile)}, String(process.pid), "utf8");`,
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { seq: 1, terminals } }) + '\\n');",
    "  } else if (method === 'hello') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' } } }) + '\\n');",
    "  } else if (method === 'terminal.list') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { terminals, hidden_finished: 0, machines: [] } }) + '\\n');",
    "  } else if (method === 'machine.list') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { machines: [] } }) + '\\n');",
    "  }",
    "});",
    "process.on('SIGUSR1', () => {",
    "  if (!subscribed) return;",
    "  const notification = { jsonrpc: '2.0', method: 'event', params: { seq: 2, type: 'status', terminal: 't2', data: { status: { state: 'working', app: 'antigravity', msg: 'Live streaming update' }, reported: true, status_ms: Date.now() } } };",
    "  process.stdout.write(JSON.stringify(notification) + '\\n');",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}



interface StepTimer {
  readonly mark: (step: string, detail?: string) => void;
}

function createStepTimer(): StepTimer {
  const startedAt = performance.now();
  let lastAt = startedAt;
  return {
    mark(step: string, detail?: string): void {
      const now = performance.now();
      const totalMs = Math.round(now - startedAt);
      const deltaMs = Math.round(now - lastAt);
      lastAt = now;
      const suffix = detail !== undefined ? ` ${detail}` : "";
      process.stdout.write(
        `[board.e2e] ${step} +${String(totalMs)}ms (${String(deltaMs)}ms)${suffix}\n`,
      );
    },
  };
}

async function setupE2eServer(timer: StepTimer) {
  const rootDir = makeTempDir("orca-board-e2e-");
  const orcaHome = join(rootDir, "orca-home");
  const alphaDir = join(rootDir, "alpha-repo");
  const zebraDir = join(rootDir, "zebra-repo");
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(zebraDir, { recursive: true });
  execFileSync("git", ["init", "-q", alphaDir], { stdio: "ignore" });
  execFileSync("git", ["init", "-q", zebraDir], { stdio: "ignore" });
  const sessionDumpFile = join(rootDir, "hc-session.txt");
  const pidFile = join(rootDir, "hc-events.pid");
  const fakeHc = writeFakeHcScript({ dir: rootDir, alphaDir, zebraDir, sessionDumpFile, pidFile });
  removeDefaultDistAfterTest = !existsSync(DEFAULT_BOARD_DIST);
  await viteBuild({
    root: BOARD_DIR,
    logLevel: "silent",
    build: { outDir: DEFAULT_BOARD_DIST, emptyOutDir: true },
  });
  timer.mark("vite_build");
  // Intentionally omit boardDistDir and ORCA_BOARD_DIST_DIR to verify default fallback (review #3)
  const server = await bootWithBoardClock((now) => startServer({
    now,
    configOptions: {
      env: { ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fakeHc, HC_SESSION: "isolated-board-e2e-57" },
    },
  }));
  timer.mark("start_server");
  return { server, sessionDumpFile, pidFile };
}

function attachNetworkTimingListeners(page: Page, timer: StepTimer): void {
  page.on("response", (response) => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.endsWith("/api/pairing/exchange")) {
      timer.mark("exchange_code", `status=${String(response.status())}`);
    } else if (pathname.endsWith("/api/events")) {
      timer.mark("sse_response", `status=${String(response.status())}`);
    }
  });
}

async function expandProjectsInScope(page: Page, testId: "sidebar-project-list" | "project-list"): Promise<void> {
  const scope = page.getByTestId(testId);
  await scope.waitFor({ state: "visible" });
  const collapsed = scope.locator('[data-testid^="project-row-"] [aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
}

async function verifyBoardInteractions(page: Page, baseUrl: string, code: string, pidFile: string, timer: StepTimer): Promise<void> {
  attachNetworkTimingListeners(page, timer);
  await page.goto(`${baseUrl}/#code=${encodeURIComponent(code)}`);
  timer.mark("page_goto");
  await page.getByTestId("sidebar-project-list").waitFor({ state: "visible" });
  expect(page.url()).toBe(`${baseUrl}/`);
  expect(await page.getByTestId("sidebar-project-list").locator('[data-testid^="project-row-"] h2').allTextContents()).toEqual(["zebra-repo", "alpha-repo"]);
  timer.mark("first_screen");

  await page.setViewportSize({ width: 800, height: 800 });
  await expandProjectsInScope(page, "project-list");
  await expect.poll(() => page.getByTestId("project-list").locator('[data-terminal-id="m1:t2"]').getAttribute("aria-label")).toContain("等你 · 要批准");
  await expect.poll(() => page.getByTestId("project-list").locator('[data-terminal-id="m1:t1"]').getAttribute("aria-label")).toContain("待查看");
  const rowBox = await page.getByTestId("project-list").locator('[data-terminal-id="m1:t1"]').boundingBox();
  const sectionBox = await page.getByTestId("project-list").locator('[data-testid^="project-section-"]').nth(1).boundingBox();
  expect(rowBox).not.toBeNull();
  expect(sectionBox).not.toBeNull();
  if (rowBox !== null && sectionBox !== null) expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(sectionBox.x + sectionBox.width + 1);
  await page.setViewportSize({ width: 1280, height: 800 });
  timer.mark("viewport_check");

  await expandProjectsInScope(page, "sidebar-project-list");
  await page.getByTestId("sidebar-project-list").getByRole("button", { name: "打开 claude-reply 的对话" }).click();
  await page.locator('aside.board-sidebar [data-terminal-id="m1:t1"] [data-status-dot="seen"]').waitFor({ state: "visible" });
  await expect.poll(() => page.locator('aside.board-sidebar [data-terminal-id="m1:t1"]').getAttribute("aria-label")).toContain("完成");
  timer.mark("mark_read");

  await page.getByTestId("locale-toggle").click();
  await expandProjectsInScope(page, "sidebar-project-list");
  await page.locator('aside.board-sidebar [data-terminal-id="m1:t2"] [data-status-dot="waiting"]').waitFor({ state: "visible" });
  await expect.poll(() => page.locator('aside.board-sidebar [data-terminal-id="m1:t2"]').getAttribute("aria-label")).toContain("Waiting · Approval");
  await page.locator('aside.board-sidebar [data-terminal-id="m1:t1"] [data-status-dot="seen"]').waitFor({ state: "visible" });
  await expect.poll(() => page.locator('aside.board-sidebar [data-terminal-id="m1:t1"]').getAttribute("aria-label")).toContain("Done");
  timer.mark("locale_switch");

  await page.setViewportSize({ width: 800, height: 800 });
  await page.reload();
  timer.mark("page_reload");
  await expandProjectsInScope(page, "project-list");
  await expect.poll(() => page.getByTestId("project-list").locator('[data-terminal-id="m1:t2"]').getAttribute("aria-label")).toContain("Waiting · Approval");
  timer.mark("reload_screen");

  const eventsPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  process.kill(eventsPid, "SIGUSR1");
  await page.getByText("Live streaming update").waitFor({ state: "visible" });
  await expect.poll(() => page.getByTestId("project-list").locator('[data-terminal-id="m1:t2"]').getAttribute("aria-label")).toContain("Processing");
  timer.mark("live_sse_update");
}

afterEach(() => {
  if (removeDefaultDistAfterTest) {
    rmSync(DEFAULT_BOARD_DIST, { recursive: true, force: true });
    removeDefaultDistAfterTest = false;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("completes one-time-code login, renders sorted projects, marks read, switches locale, and receives live SSE updates", async () => {
  const timer = createStepTimer();
  const { server, sessionDumpFile, pidFile } = await setupE2eServer(timer);
  let browser: Browser | null = null;
  try {
    expect(readFileSync(sessionDumpFile, "utf8")).toBe("isolated-board-e2e-57");
    const code = await mintBoardPairingCode(server);
    timer.mark("mint_code");
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    timer.mark("browser_launch", `bin=${basename(executablePath)}`);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "zh-CN",
    });
    const page = await context.newPage();
    timer.mark("new_page");
    await verifyBoardInteractions(page, server.baseUrl, code, pidFile, timer);
  } finally {
    if (browser !== null) {
      await browser.close();
      timer.mark("browser_close");
    }
    await server.stop();
    timer.mark("server_stop");
  }
});

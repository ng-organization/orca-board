// #771 acceptance fixture (#738 quota page 5/5): real server + built board + fake herdr-core (FakeU5Core, one idle AI)
// + fake quota commands (quota-api-test-fixture's writeFakeQuotaCommand) configured in a temporary ORCA_HOME, opened
// in a real headless browser. A page can instead have GET /quota answered in the browser (route payloads) when a
// test needs exact control over refresh timing, cooldown or stale data. Every GET /quota the page sends is logged.
// Elements are found the way a person sees them: landmarks, roles, accessible names and visible text; the only
// data-testid used is the existing mobile drawer content.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { API_PREFIX, type ListQuotaOutput } from "@orca-board/contract";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { FakeU5Core } from "./board-conversation-u5-test-fixture.ts";
import { QUOTA_TIME_ZONE, agySwapStdout, claudeStandardStdout, type PlantedPrivacy } from "./board-quota-data-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand } from "./quota-api-test-fixture.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const QUOTA_PATH = `${API_PREFIX}/quota`;

export interface QuotaViewport {
  readonly width: number;
  readonly height: number;
}

export const QUOTA_MOBILE: QuotaViewport = { width: 390, height: 844 };
export const QUOTA_DESKTOP: QuotaViewport = { width: 1280, height: 800 };

export interface QuotaBoardSetup extends PlantedPrivacy {
  /** "short name" -> account number, per provider, written to [accounts.m1.<provider>]. */
  readonly claudeShortNames: Readonly<Record<string, string>>;
  readonly agyShortNames: Readonly<Record<string, string>>;
}

export type QuotaResponder = (refresh: boolean) => Promise<ListQuotaOutput>;

interface OpenQuotaPageOptions {
  readonly viewport: QuotaViewport;
  readonly touch: boolean;
  /** Answer GET /quota in the browser instead of letting it reach the server. */
  readonly respond?: QuotaResponder;
  /** Install Playwright's page clock before the board loads (time keeps flowing until moved). */
  readonly installClock?: boolean;
}

export interface QuotaPageHandle {
  readonly page: Page;
  /** `refresh` flag of every GET /quota the page sent so far, in order. */
  readonly quotaRequests: () => readonly boolean[];
  readonly close: () => Promise<void>;
}

export interface QuotaBoard {
  readonly openPage: (options: OpenQuotaPageOptions) => Promise<QuotaPageHandle>;
  readonly close: () => Promise<void>;
}

function tomlTable(header: string, entries: Readonly<Record<string, string>>): string {
  const lines = Object.entries(entries).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`);
  return [`[${header}]`, ...lines, ""].join("\n");
}

function configToml(setup: QuotaBoardSetup, claudeArgv: readonly string[], agyArgv: readonly string[]): string {
  return [
    `[providers.claude_code]\nquota_command = ${JSON.stringify(claudeArgv)}\n`,
    `[providers.agy]\nquota_command = ${JSON.stringify(agyArgv)}\n`,
    tomlTable("accounts.m1.claude_code", setup.claudeShortNames),
    tomlTable("accounts.m1.agy", setup.agyShortNames),
  ].join("\n");
}

async function runCleanups(cleanups: readonly (() => Promise<void>)[]): Promise<void> {
  for (const cleanup of cleanups) await cleanup();
}

async function bootQuotaServer(rootDir: string, setup: QuotaBoardSetup, core: FakeU5Core): Promise<RunningServer> {
  const claude = writeFakeQuotaCommand("claude-quota-771", { stdout: claudeStandardStdout(setup) });
  const agy = writeFakeQuotaCommand("agy-quota-771", { stdout: agySwapStdout(setup) });
  const orcaHome = join(rootDir, "orca-home");
  const homeDir = join(rootDir, "home");
  mkdirSync(join(orcaHome, "config"), { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(orcaHome, "config", "config.toml"), configToml(setup, claude.argv, agy.argv), { encoding: "utf8", mode: 0o600 });
  const distDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-board-quota-e2e-771",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env, homeDir }, sessionLocator: NO_SESSION, now }));
}

/** Starts the fake core, the server (fake quota commands configured) and a browser; `close` tears everything down. */
export async function startQuotaBoard(setup: QuotaBoardSetup): Promise<QuotaBoard> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-quota-771-")));
  const cleanups: (() => Promise<void>)[] = [
    cleanupQuotaApi,
    () => {
      rmSync(rootDir, { recursive: true, force: true });
      return Promise.resolve();
    },
  ];
  try {
    const core = await FakeU5Core.start([{ address: "t1", name: "quota-agent", project: "quota-proj", state: "idle" }], rootDir);
    cleanups.unshift(() => core.close());
    const server = await bootQuotaServer(rootDir, setup, core);
    cleanups.unshift(() => server.stop());
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    const browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    cleanups.unshift(() => browser.close());
    return { openPage: (options) => openQuotaPage(browser, server, options), close: () => runCleanups(cleanups) };
  } catch (err: unknown) {
    await runCleanups(cleanups);
    throw err;
  }
}

async function watchQuotaRequests(context: BrowserContext, respond: QuotaResponder | undefined): Promise<boolean[]> {
  const flags: boolean[] = [];
  const isQuota = (url: URL): boolean => url.pathname === QUOTA_PATH;
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (isQuota(url)) flags.push(url.searchParams.get("refresh") === "true");
  });
  if (respond !== undefined) {
    await context.route(isQuota, async (route) => {
      const refresh = new URL(route.request().url()).searchParams.get("refresh") === "true";
      const body = JSON.stringify(await respond(refresh));
      await route.fulfill({ status: 200, contentType: "application/json", body });
    });
  }
  return flags;
}

async function openQuotaPage(browser: Browser, server: RunningServer, options: OpenQuotaPageOptions): Promise<QuotaPageHandle> {
  const context = await browser.newContext({
    viewport: { ...options.viewport }, locale: "zh-CN", timezoneId: QUOTA_TIME_ZONE, hasTouch: options.touch,
  });
  context.setDefaultTimeout(6_000);
  const flags = await watchQuotaRequests(context, options.respond);
  const page = await context.newPage();
  if (options.installClock === true) await page.clock.install();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.getByRole("navigation").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  const close = async (): Promise<void> => {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  };
  return { page, quotaRequests: () => [...flags], close };
}

// ───────── Locators (by landmark, role and accessible name) ─────────
/** The visible bottom-entries landmark (in the open drawer when there is one). */
export function visibleBottomNav(page: Page, navName: RegExp): Locator {
  return page.getByRole("navigation", { name: navName }).filter({ visible: true }).last();
}

export function drawerBottomNav(page: Page, navName: RegExp): Locator {
  return page.getByTestId("mobile-drawer-content").getByRole("navigation", { name: navName });
}

export function entryButton(nav: Locator, name: string): Locator {
  return nav.getByRole("button", { name, exact: true });
}

export function visibleButton(page: Page, name: RegExp): Locator {
  return page.getByRole("button", { name }).filter({ visible: true }).first();
}

export function quotaHeading(page: Page, title: string): Locator {
  return page.getByRole("heading", { name: title, exact: true }).filter({ visible: true }).first();
}

/** The quota page: the innermost visible <section> that holds the page title heading. */
export function quotaRoot(page: Page, title: string): Locator {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: title, exact: true }) }).filter({ visible: true }).last();
}

/** The refresh button in the quota page's top bar (`name` may cover its refreshing / cooldown wording). */
export function quotaRefreshButton(root: Locator, name: RegExp): Locator {
  return root.locator("header").getByRole("button", { name }).first();
}

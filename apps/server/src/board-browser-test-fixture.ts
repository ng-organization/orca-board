import { existsSync as nodeExistsSync, readdirSync as nodeReaddirSync } from "node:fs";
import { homedir as nodeHomedir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from "playwright-core";
import { z } from "zod";
import {
  bootWithDistCleanup, createScopedBoardContexts, createSharedBoardBrowserManager, resolvePrebuiltBoardDist,
  withTrackedBrowserContexts, type ResolvePrebuiltBoardDistOptions, type ResolvedBoardDist, type ScopedBoardContexts,
} from "./board-browser-shared-test-fixture.ts";

export {
  bootWithDistCleanup, createScopedBoardContexts, resolvePrebuiltBoardDist, withTrackedBrowserContexts,
  type ResolvePrebuiltBoardDistOptions, type ResolvedBoardDist, type ScopedBoardContexts,
};

export const CHROMIUM_LAUNCH_ARGS: readonly string[] = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-gpu",
  "--disable-software-rasterizer",
  "--no-proxy-server",
  "--host-resolver-rules=MAP *.tailnet.example 127.0.0.1",
  "--unsafely-treat-insecure-origin-as-secure=*.tailnet.example",
];

export interface ResolveBrowserOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly bundledExecutablePath: string;
  readonly existsSync?: (target: string) => boolean;
  readonly readdirSync?: (target: string) => readonly string[];
}

const REVISION_RE = /[\\/]chromium-(\d+)[\\/]/u;

function resolvePlaywrightCacheDir(
  platform: NodeJS.Platform,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const custom = env["PLAYWRIGHT_BROWSERS_PATH"]?.trim();
  if (custom !== undefined && custom.length > 0 && custom !== "0") {
    return custom;
  }
  if (platform === "darwin") {
    return join(homeDir, "Library", "Caches", "ms-playwright");
  }
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"]?.trim();
    const base = localAppData !== undefined && localAppData.length > 0 ? localAppData : join(homeDir, "AppData", "Local");
    return join(base, "ms-playwright");
  }
  const xdgCache = env["XDG_CACHE_HOME"]?.trim();
  const base = xdgCache !== undefined && xdgCache.length > 0 ? xdgCache : join(homeDir, ".cache");
  return join(base, "ms-playwright");
}

function getHeadlessShellRelPaths(
  platform: NodeJS.Platform,
  arch: string,
): readonly (readonly string[])[] {
  if (platform === "darwin") {
    return arch === "arm64"
      ? [["chrome-headless-shell-mac-arm64", "chrome-headless-shell"]]
      : [["chrome-headless-shell-mac-x64", "chrome-headless-shell"]];
  }
  if (platform === "win32") {
    return [["chrome-headless-shell-win64", "chrome-headless-shell.exe"]];
  }
  return arch === "arm64"
    ? [["chrome-headless-shell-linux-arm64", "chrome-headless-shell"]]
    : [
        ["chrome-headless-shell-linux64", "chrome-headless-shell"],
        ["chrome-linux", "headless_shell"],
      ];
}

function getChromiumRelPaths(
  platform: NodeJS.Platform,
  arch: string,
): readonly (readonly string[])[] {
  if (platform === "darwin") {
    const dir = arch === "arm64" ? "chrome-mac-arm64" : "chrome-mac-x64";
    return [[dir, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"]];
  }
  if (platform === "win32") {
    return [["chrome-win64", "chrome.exe"]];
  }
  return arch === "arm64"
    ? [["chrome-linux-arm64", "chrome"]]
    : [
        ["chrome-linux64", "chrome"],
        ["chrome-linux", "chrome"],
      ];
}

function getSystemBrowserCandidates(platform: NodeJS.Platform): readonly string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (platform === "linux") {
    return [
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ];
  }
  return [];
}

function isStrictCiHeadlessShellRequired(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (env["ORCA_REQUIRE_PINNED_HEADLESS_SHELL"] === "1") {
    return true;
  }
  const runId = env["GITHUB_RUN_ID"]?.trim() ?? "";
  return env["GITHUB_ACTIONS"] === "true" && runId.length > 0;
}

function findFirstExisting(
  baseDir: string,
  relPaths: readonly (readonly string[])[],
  exists: (target: string) => boolean,
): string | null {
  for (const parts of relPaths) {
    const candidate = join(baseDir, ...parts);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findNewestCachedBinary(
  cacheDir: string,
  prefix: string,
  relPaths: readonly (readonly string[])[],
  exists: (target: string) => boolean,
  readdir: (target: string) => readonly string[],
): string | null {
  if (!exists(cacheDir)) {
    return null;
  }
  const entries = readdir(cacheDir)
    .map((name) => {
      if (!name.startsWith(prefix)) return null;
      const revText = name.slice(prefix.length);
      if (!/^\d+$/u.test(revText)) return null;
      return { name, rev: Number.parseInt(revText, 10) };
    })
    .filter((item): item is { readonly name: string; readonly rev: number } => item !== null)
    .sort((a, b) => b.rev - a.rev);
  for (const entry of entries) {
    const found = findFirstExisting(join(cacheDir, entry.name), relPaths, exists);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function formatMissingBrowserError(expectedHint: string | null, strictCi: boolean): string {
  const scope = strictCi
    ? `Pinned Playwright chrome-headless-shell is required in CI (${expectedHint ?? "unknown revision"}) and system Chrome fallback is disabled.`
    : "No Chromium/Chrome executable found for Playwright board e2e test.";
  return `${scope} Run "bash tools/testing/headless-browser/install-chromium-headless-shell.sh" or set ORCA_PLAYWRIGHT_EXECUTABLE_PATH to a valid Chromium/Chrome executable.`;
}

export function resolveBoardBrowserExecutable(options: ResolveBrowserOptions): string {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const homeDir = options.homeDir ?? nodeHomedir();
  const env = options.env ?? process.env;
  const exists = options.existsSync ?? nodeExistsSync;
  const readdir = options.readdirSync ?? ((dir: string) => nodeReaddirSync(dir));

  const envPath = env["ORCA_PLAYWRIGHT_EXECUTABLE_PATH"]?.trim();
  if (envPath !== undefined && envPath.length > 0) {
    if (exists(envPath)) return envPath;
    throw new Error(`ORCA_PLAYWRIGHT_EXECUTABLE_PATH points to a missing file: ${envPath}`);
  }

  const cacheDir = resolvePlaywrightCacheDir(platform, homeDir, env);
  const shellRelPaths = getHeadlessShellRelPaths(platform, arch);
  const revision = REVISION_RE.exec(options.bundledExecutablePath)?.[1] ?? null;
  const pinnedDir = revision !== null ? join(cacheDir, `chromium_headless_shell-${revision}`) : null;
  if (pinnedDir !== null) {
    const pinnedShell = findFirstExisting(pinnedDir, shellRelPaths, exists);
    if (pinnedShell !== null) return pinnedShell;
  }

  if (isStrictCiHeadlessShellRequired(env)) {
    throw new Error(formatMissingBrowserError(pinnedDir, true));
  }

  if (exists(options.bundledExecutablePath)) return options.bundledExecutablePath;
  const fallbackShell = findNewestCachedBinary(cacheDir, "chromium_headless_shell-", shellRelPaths, exists, readdir);
  if (fallbackShell !== null) return fallbackShell;
  const fallbackChromium = findNewestCachedBinary(cacheDir, "chromium-", getChromiumRelPaths(platform, arch), exists, readdir);
  if (fallbackChromium !== null) return fallbackChromium;
  for (const candidate of getSystemBrowserCandidates(platform)) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(formatMissingBrowserError(pinnedDir, false));
}

interface BoardTestClock {
  readonly now: () => Date;
  readonly advanceMs: (deltaMs: number) => void;
}

const PAIRING_CLOCK_STEP_MS = 1_100;
const boardServerClocks = new WeakMap<object, BoardTestClock>();
const mintedPairingServers = new WeakSet<object>();

function createBoardTestClock(baseNow: () => Date = () => new Date()): BoardTestClock {
  let offsetMs = 0;
  return {
    now: (): Date => new Date(baseNow().getTime() + offsetMs),
    advanceMs: (deltaMs: number): void => {
      offsetMs += deltaMs;
    },
  };
}

export async function bootWithBoardClock<T extends object>(
  boot: (now: () => Date) => Promise<T>,
  baseNow?: () => Date,
): Promise<T> {
  const clock = createBoardTestClock(baseNow);
  const server = await boot(clock.now);
  boardServerClocks.set(server, clock);
  return server;
}

export async function mintBoardPairingCode(
  server: {
    readonly baseUrl: string;
    readonly ownerToken: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (mintedPairingServers.has(server)) {
    const clock = boardServerClocks.get(server);
    if (clock === undefined) {
      throw new Error(
        "mintBoardPairingCode called multiple times on the same server without bootWithBoardClock; inject the controllable clock via startServer({ now }).",
      );
    }
    clock.advanceMs(PAIRING_CLOCK_STEP_MS);
  } else {
    mintedPairingServers.add(server);
  }
  const res = await fetchImpl(`${server.baseUrl}${API_PREFIX}/pairing`, {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${server.ownerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`mintBoardPairingCode failed (${String(res.status)}): ${text}`);
  }
  return parseJson(text, z.object({ code: z.string() })).code;
}

export async function expandCollapsedProjects(scope: Page | Locator): Promise<void> {
  await scope
    .locator('[data-testid^="project-row-"], [data-testid="board-empty"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 8_000 });
  const toggles = scope.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true });
  for (let round = 0; round < 32; round += 1) {
    if ((await toggles.count()) === 0) return;
    await toggles.first().click();
  }
}

const sharedBoardBrowser = createSharedBoardBrowserManager<Browser, BrowserContext>(() => {
  const executablePath = resolveBoardBrowserExecutable({
    bundledExecutablePath: chromium.executablePath(),
  });
  return chromium.launch({
    headless: true,
    executablePath,
    args: [...CHROMIUM_LAUNCH_ARGS],
  });
});

export function getSharedBoardBrowser(): Promise<Browser> {
  return sharedBoardBrowser.getSharedBoardBrowser();
}

export function withBoardBrowserContext<T>(
  options: BrowserContextOptions | undefined,
  fn: (context: BrowserContext) => Promise<T>,
): Promise<T> {
  return sharedBoardBrowser.withBoardBrowserContext(options, fn);
}

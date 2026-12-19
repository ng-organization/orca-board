import { statSync, type Stats } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { BrowserContextOptions } from "playwright-core";
import { build as viteBuild } from "vite";

const PREBUILT_BOARD_DIST_ENV = "ORCA_TEST_PREBUILT_BOARD_DIST";
const FALLBACK_BOARD_DIST_PREFIX = "orca-board-dist-";
const BOARD_DIR = resolve(import.meta.dirname, "../../board");

export interface ResolvePrebuiltBoardDistOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowFallbackBuild?: boolean;
}

export interface ResolvedBoardDist {
  readonly distDir: string;
  readonly prebuilt: boolean;
  readonly cleanup: () => Promise<void>;
}

function statOrNull(target: string): Stats | null {
  try {
    return statSync(target);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function validatePrebuiltBoardDist(distDir: string): string {
  const dirStat = statOrNull(distDir);
  if (dirStat === null || !dirStat.isDirectory()) {
    throw new Error(
      `${PREBUILT_BOARD_DIST_ENV} points to a missing or non-directory path (expected built board containing index.html): ${distDir}`,
    );
  }
  const indexPath = join(distDir, "index.html");
  const indexStat = statOrNull(indexPath);
  if (indexStat === null || !indexStat.isFile()) {
    throw new Error(
      `${PREBUILT_BOARD_DIST_ENV} directory is missing index.html: ${distDir}`,
    );
  }
  return distDir;
}

async function cleanupFallbackDistDir(distDir: string): Promise<void> {
  if (!isAbsolute(distDir) || !basename(distDir).startsWith(FALLBACK_BOARD_DIST_PREFIX)) {
    return;
  }
  await rm(distDir, { recursive: true, force: true });
}

export async function resolvePrebuiltBoardDist(
  options?: ResolvePrebuiltBoardDistOptions,
): Promise<ResolvedBoardDist> {
  const env = options?.env ?? process.env;
  const rawEnvPath = env[PREBUILT_BOARD_DIST_ENV]?.trim();
  if (rawEnvPath !== undefined && rawEnvPath.length > 0) {
    const distDir = validatePrebuiltBoardDist(rawEnvPath);
    return {
      distDir,
      prebuilt: true,
      cleanup: (): Promise<void> => Promise.resolve(),
    };
  }
  if (options?.allowFallbackBuild === false) {
    throw new Error(
      `${PREBUILT_BOARD_DIST_ENV} is not set and fallback board build is disabled.`,
    );
  }
  const distDir = await mkdtemp(join(tmpdir(), FALLBACK_BOARD_DIST_PREFIX));
  try {
    await viteBuild({
      root: BOARD_DIR,
      logLevel: "silent",
      build: {
        outDir: distDir,
        emptyOutDir: true,
      },
    });
    return {
      distDir,
      prebuilt: false,
      cleanup: () => cleanupFallbackDistDir(distDir),
    };
  } catch (err: unknown) {
    await cleanupFallbackDistDir(distDir);
    throw err;
  }
}

export interface SharedBrowserContextLike {
  readonly close: () => Promise<void>;
  readonly once?: (event: "close", listener: () => void) => unknown;
}

export interface SharedBrowserLike<TContext extends SharedBrowserContextLike> {
  readonly isConnected: () => boolean;
  readonly once: (event: "disconnected", listener: () => void) => unknown;
  readonly newContext: (options?: BrowserContextOptions) => Promise<TContext>;
  readonly close: () => Promise<void>;
}

export interface ScopedBoardContexts<TContext extends SharedBrowserContextLike> {
  readonly newContext: (options?: BrowserContextOptions) => Promise<TContext>;
  readonly closeAll: () => Promise<void>;
}

function attachServerStopCleanup<T extends { stop(): Promise<void> }>(
  server: T,
  cleanup: () => Promise<void>,
): T {
  const originalStop = server.stop.bind(server);
  let cleanupPromise: Promise<void> | null = null;
  return Object.assign(server, {
    stop: async (): Promise<void> => {
      try {
        await originalStop();
      } finally {
        cleanupPromise ??= cleanup();
        await cleanupPromise;
      }
    },
  });
}

export async function bootWithDistCleanup<T extends { stop(): Promise<void> }>(
  dist: ResolvedBoardDist,
  boot: (boardDistDir: string) => Promise<T>,
): Promise<T> {
  try {
    const server = await boot(dist.distDir);
    return attachServerStopCleanup(server, dist.cleanup);
  } catch (err: unknown) {
    await dist.cleanup();
    throw err;
  }
}

export function createScopedBoardContexts<TContext extends SharedBrowserContextLike>(
  browser: SharedBrowserLike<TContext>,
): ScopedBoardContexts<TContext> {
  const opened = new Set<TContext>();
  return {
    newContext: async (options?: BrowserContextOptions): Promise<TContext> => {
      const context = await browser.newContext(options);
      opened.add(context);
      context.once?.("close", () => {
        opened.delete(context);
      });
      return context;
    },
    closeAll: async (): Promise<void> => {
      if (!browser.isConnected()) {
        opened.clear();
        return;
      }
      for (const context of [...opened]) {
        opened.delete(context);
        await context.close();
      }
    },
  };
}

async function closeAddedBrowserContexts(
  browser: { readonly isConnected: () => boolean; readonly contexts: () => readonly SharedBrowserContextLike[] },
  baseline: ReadonlySet<SharedBrowserContextLike>,
): Promise<void> {
  if (!browser.isConnected()) return;
  for (const context of browser.contexts()) {
    if (!baseline.has(context)) await context.close();
  }
}

export async function withTrackedBrowserContexts<
  TBrowser extends {
    readonly isConnected: () => boolean;
    readonly contexts: () => readonly SharedBrowserContextLike[];
  },
  T,
>(
  browser: TBrowser,
  fn: (browser: TBrowser) => Promise<T>,
): Promise<T> {
  const baseline = new Set<SharedBrowserContextLike>(browser.contexts());
  try {
    return await fn(browser);
  } finally {
    await closeAddedBrowserContexts(browser, baseline);
  }
}

export interface SharedBoardBrowserManager<
  TBrowser extends SharedBrowserLike<TContext>,
  TContext extends SharedBrowserContextLike,
> {
  readonly getSharedBoardBrowser: () => Promise<TBrowser>;
  readonly withBoardBrowserContext: <T>(
    options: BrowserContextOptions | undefined,
    fn: (context: TContext) => Promise<T>,
  ) => Promise<T>;
  readonly closeSharedBoardBrowser: () => Promise<void>;
}

function triggerBestEffortClose(browser: SharedBrowserLike<SharedBrowserContextLike>): void {
  if (!browser.isConnected()) {
    return;
  }
  const closing = browser.close();
  closing.catch((err: unknown) => {
    if (browser.isConnected()) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Failed to close shared board browser during worker exit: ${detail}\n`);
    }
  });
}

function registerWorkerShutdownHook(onShutdown: () => void): void {
  process.once("beforeExit", onShutdown);
  process.once("disconnect", onShutdown);
  process.once("exit", onShutdown);
}

async function runWithBrowserContext<
  TBrowser extends SharedBrowserLike<TContext>,
  TContext extends SharedBrowserContextLike,
  T,
>(
  getBrowser: () => Promise<TBrowser>,
  options: BrowserContextOptions | undefined,
  fn: (context: TContext) => Promise<T>,
): Promise<T> {
  const browser = await getBrowser();
  const context = await browser.newContext(options);
  try {
    return await fn(context);
  } finally {
    if (browser.isConnected()) {
      await context.close();
    }
  }
}

export function createSharedBoardBrowserManager<
  TBrowser extends SharedBrowserLike<TContext>,
  TContext extends SharedBrowserContextLike,
>(
  launchBrowser: () => Promise<TBrowser>,
): SharedBoardBrowserManager<TBrowser, TContext> {
  let activeBrowser: TBrowser | null = null;
  let launchPromise: Promise<TBrowser> | null = null;
  let exitHookRegistered = false;

  const handleWorkerShutdown = (): void => {
    const browser = activeBrowser;
    activeBrowser = null;
    if (browser !== null) {
      triggerBestEffortClose(browser);
    }
  };

  const trackBrowser = (browser: TBrowser): TBrowser => {
    browser.once("disconnected", () => {
      if (activeBrowser === browser) activeBrowser = null;
    });
    activeBrowser = browser;
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      registerWorkerShutdownHook(handleWorkerShutdown);
    }
    return browser;
  };

  const getSharedBoardBrowser = async (): Promise<TBrowser> => {
    if (activeBrowser !== null && activeBrowser.isConnected()) return activeBrowser;
    activeBrowser = null;
    if (launchPromise !== null) return launchPromise;
    const pending = launchBrowser().then(trackBrowser);
    launchPromise = pending;
    try {
      return await pending;
    } finally {
      if (launchPromise === pending) launchPromise = null;
    }
  };

  const closeSharedBoardBrowser = async (): Promise<void> => {
    const browser = activeBrowser;
    activeBrowser = null;
    if (browser !== null && browser.isConnected()) await browser.close();
  };

  return {
    getSharedBoardBrowser,
    withBoardBrowserContext: <T>(
      options: BrowserContextOptions | undefined,
      fn: (context: TContext) => Promise<T>,
    ): Promise<T> => runWithBrowserContext(getSharedBoardBrowser, options, fn),
    closeSharedBoardBrowser,
  };
}

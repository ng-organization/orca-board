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

/** 只登记经它开出来的窗口；closeAll 先等还没开好的开好，再逐个关，有一个关不掉也接着关其余的，最后把错误报出来。 */
export function createScopedBoardContexts<TContext extends SharedBrowserContextLike>(
  browser: SharedBrowserLike<TContext>,
): ScopedBoardContexts<TContext> {
  const opening = new Set<Promise<TContext>>();
  const opened = new Set<TContext>();
  return {
    newContext: async (options?: BrowserContextOptions): Promise<TContext> => {
      const pending = browser.newContext(options);
      opening.add(pending);
      try {
        const context = await pending;
        opened.add(context);
        context.once?.("close", () => {
          opened.delete(context);
        });
        return context;
      } finally {
        opening.delete(pending);
      }
    },
    closeAll: async (): Promise<void> => {
      await Promise.allSettled(opening);
      if (!browser.isConnected()) {
        opened.clear();
        return;
      }
      const closing = [...opened];
      opened.clear();
      const failures: unknown[] = [];
      for (const context of closing) {
        try {
          await context.close();
        } catch (err: unknown) {
          failures.push(err);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Failed to close several browser contexts");
    },
  };
}

/**
 * 交给 fn 的是共用浏览器外面包的一层：经它开的窗口（newPage 内部也走 newContext）记在这一次名下，收尾只关这些。
 * 不能按「后来新出现的」来认：前一条测试超时后代码还在跑，收尾时后一条已经在同一个浏览器上开了窗口。
 */
export async function withTrackedBrowserContexts<
  TBrowser extends SharedBrowserLike<SharedBrowserContextLike>,
  T,
>(
  browser: TBrowser,
  fn: (browser: TBrowser) => Promise<T>,
): Promise<T> {
  const own = createScopedBoardContexts(browser);
  const ownBrowser = new Proxy(browser, {
    get: (target, property): unknown =>
      property === "newContext" ? own.newContext : Reflect.get(target, property),
  });
  try {
    return await fn(ownBrowser);
  } finally {
    await own.closeAll();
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

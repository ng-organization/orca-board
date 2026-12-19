import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootWithDistCleanup,
  createScopedBoardContexts,
  createSharedBoardBrowserManager,
  resolvePrebuiltBoardDist,
  withTrackedBrowserContexts,
  type SharedBrowserContextLike,
  type SharedBrowserLike,
} from "./board-browser-shared-test-fixture.ts";

const mockViteBuild = vi.hoisted(() => vi.fn<(config?: unknown) => Promise<unknown>>());

vi.mock("vite", () => ({
  build: (config?: unknown) => mockViteBuild(config),
}));

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  mockViteBuild.mockReset();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeBrowserControl {
  readonly browser: SharedBrowserLike<SharedBrowserContextLike>;
  readonly closedContexts: number[];
  readonly closeCount: () => number;
  readonly disconnect: () => void;
}

function createFakeBrowser(): FakeBrowserControl {
  const emitter = new EventEmitter();
  let connected = true;
  let closes = 0;
  let contextSeq = 0;
  const closedContexts: number[] = [];

  const disconnect = (): void => {
    if (!connected) return;
    connected = false;
    emitter.emit("disconnected");
  };

  const browser: SharedBrowserLike<SharedBrowserContextLike> = {
    isConnected: () => connected,
    once: (event: "disconnected", listener: () => void) => {
      emitter.once(event, listener);
      return browser;
    },
    close: (): Promise<void> => {
      closes += 1;
      disconnect();
      return Promise.resolve();
    },
    newContext: (): Promise<SharedBrowserContextLike> => {
      const ctxId = ++contextSeq;
      return Promise.resolve({
        close: (): Promise<void> => {
          closedContexts.push(ctxId);
          return Promise.resolve();
        },
      });
    },
  };

  return {
    browser,
    closedContexts,
    closeCount: () => closes,
    disconnect,
  };
}

describe("resolvePrebuiltBoardDist", () => {
  it("returns validated prebuilt directory without calling vite.build or deleting it on cleanup", async () => {
    const dir = makeTempDir("orca-shared-unit-");
    writeFileSync(join(dir, "index.html"), "<!doctype html>", "utf8");
    const resolved = await resolvePrebuiltBoardDist({
      env: { ORCA_TEST_PREBUILT_BOARD_DIST: dir },
    });
    expect(resolved.distDir).toBe(dir);
    expect(resolved.prebuilt).toBe(true);
    await resolved.cleanup();
    expect(existsSync(join(dir, "index.html"))).toBe(true);
    expect(mockViteBuild).not.toHaveBeenCalled();
  });

  it("throws when ORCA_TEST_PREBUILT_BOARD_DIST points to a file instead of a directory", async () => {
    const dir = makeTempDir("orca-shared-unit-");
    const filePath = join(dir, "index.html");
    writeFileSync(filePath, "<!doctype html>", "utf8");
    await expect(
      resolvePrebuiltBoardDist({
        env: { ORCA_TEST_PREBUILT_BOARD_DIST: filePath },
        allowFallbackBuild: true,
      }),
    ).rejects.toThrow(/ORCA_TEST_PREBUILT_BOARD_DIST/u);
    expect(mockViteBuild).not.toHaveBeenCalled();
  });

  it("throws when ORCA_TEST_PREBUILT_BOARD_DIST is unset and allowFallbackBuild is false", async () => {
    await expect(
      resolvePrebuiltBoardDist({
        env: { ORCA_TEST_PREBUILT_BOARD_DIST: "   " },
        allowFallbackBuild: false,
      }),
    ).rejects.toThrow(/ORCA_TEST_PREBUILT_BOARD_DIST/u);
    expect(mockViteBuild).not.toHaveBeenCalled();
  });

  it("builds into a temp dir and cleans it up when env is unset and fallback is allowed", async () => {
    mockViteBuild.mockImplementation(() => Promise.resolve({}));
    const resolved = await resolvePrebuiltBoardDist({ env: {} });
    expect(resolved.prebuilt).toBe(false);
    expect(existsSync(resolved.distDir)).toBe(true);
    expect(mockViteBuild).toHaveBeenCalledTimes(1);
    await resolved.cleanup();
    expect(existsSync(resolved.distDir)).toBe(false);
  });

  it("removes temp fallback dir when vite.build rejects", async () => {
    let capturedOutDir = "";
    mockViteBuild.mockImplementation((cfg: unknown) => {
      if (typeof cfg === "object" && cfg !== null) {
        const buildOpt: unknown = Reflect.get(cfg, "build");
        if (typeof buildOpt === "object" && buildOpt !== null) {
          const outDir: unknown = Reflect.get(buildOpt, "outDir");
          if (typeof outDir === "string") capturedOutDir = outDir;
        }
      }
      return Promise.reject(new Error("boom"));
    });
    await expect(resolvePrebuiltBoardDist({ env: {} })).rejects.toThrow("boom");
    expect(capturedOutDir).not.toBe("");
    expect(existsSync(capturedOutDir)).toBe(false);
  });
});

describe("createSharedBoardBrowserManager", () => {
  it("shares one in-flight launch across concurrent callers and relaunches after disconnect", async () => {
    const first = createFakeBrowser();
    const second = createFakeBrowser();
    const browsers = [first.browser, second.browser];
    let launches = 0;
    const manager = createSharedBoardBrowserManager(async () => {
      const next = browsers[launches];
      launches += 1;
      await Promise.resolve();
      if (next === undefined) throw new Error("unexpected launch");
      return next;
    });

    const [a, b] = await Promise.all([
      manager.getSharedBoardBrowser(),
      manager.getSharedBoardBrowser(),
    ]);
    expect(a).toBe(first.browser);
    expect(b).toBe(first.browser);
    expect(launches).toBe(1);

    first.disconnect();
    const c = await manager.getSharedBoardBrowser();
    expect(c).toBe(second.browser);
    expect(launches).toBe(2);

    await manager.closeSharedBoardBrowser();
    expect(second.closeCount()).toBe(1);
  });

  it("closes context even when callback throws, and skips close if browser disconnected mid-callback", async () => {
    const fake = createFakeBrowser();
    const manager = createSharedBoardBrowserManager(() => Promise.resolve(fake.browser));

    await expect(
      manager.withBoardBrowserContext(undefined, () => Promise.reject(new Error("ctx-fail"))),
    ).rejects.toThrow("ctx-fail");
    expect(fake.closedContexts).toEqual([1]);

    await manager.withBoardBrowserContext(undefined, () => {
      fake.disconnect();
      return Promise.resolve("ok");
    });
    expect(fake.closedContexts).toEqual([1]);
    await manager.closeSharedBoardBrowser();
  });
});

describe("bootWithDistCleanup and scoped context helpers", () => {
  it("cleans up dist on server stop or failed boot and closes scoped/tracked contexts", async () => {
    let distCleanups = 0;
    const dist = { distDir: "/prebuilt", prebuilt: true, cleanup: () => { distCleanups += 1; return Promise.resolve(); } };
    await expect(bootWithDistCleanup(dist, () => Promise.reject(new Error("boot-fail")))).rejects.toThrow("boot-fail");
    expect(distCleanups).toBe(1);

    let stops = 0;
    const rawServer = { stop: () => { stops += 1; return Promise.resolve(); } };
    const booted = await bootWithDistCleanup(dist, () => Promise.resolve(rawServer));
    expect(booted).toBe(rawServer);
    await booted.stop();
    await booted.stop();
    expect(stops).toBe(2);
    expect(distCleanups).toBe(2);

    const fake = createFakeBrowser();
    const scoped = createScopedBoardContexts(fake.browser);
    await scoped.newContext();
    await scoped.newContext();
    await scoped.closeAll();
    expect(fake.closedContexts).toEqual([1, 2]);

    const closedTracked: string[] = [];
    const baselineCtx = { close: () => { closedTracked.push("base"); return Promise.resolve(); } };
    const addedCtx = { close: () => { closedTracked.push("added"); return Promise.resolve(); } };
    const active: SharedBrowserContextLike[] = [baselineCtx];
    await withTrackedBrowserContexts({ isConnected: () => true, contexts: () => active }, () => {
      active.push(addedCtx);
      return Promise.resolve();
    });
    expect(closedTracked).toEqual(["added"]);
  });
});

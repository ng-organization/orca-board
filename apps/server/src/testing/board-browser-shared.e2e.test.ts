// #889 验收（e2e 项目）：看板预打包路径解析与 worker 级共享浏览器。
// AC3：resolvePrebuiltBoardDist() 在 ORCA_TEST_PREBUILT_BOARD_DIST 指向含 index.html 的只读目录时原样返回、prebuilt 为 true、不调 vite build；
//   不传参数时用本次 e2e 运行设好的变量；埋错（目录里的 index.html 被删、指向不存在的路径）必须报错，允许回退打包也不静默回退。
// AC4：同一 worker 内 getSharedBoardBrowser() 两次拿到同一个连着的 Browser；withBoardBrowserContext 每次在它上面新开 context、用完关掉，
//   前一次写进 localStorage 的键后一次读不到；手动 close() 掉共享浏览器后，下一次 withBoardBrowserContext 自动拉起新浏览器照常能用。
// 新导出还没写，本文件不静态具名导入它们：用 import * 拿模块对象，Reflect.get 取导出、运行时核类型后再调。
// 只拦外部依赖 vite（记下 build 调用、照常转给真 vite），不 mock 项目自己的模块。页面用 context.route 应答一个假域名，不连网。
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext } from "playwright-core";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as boardBrowserFixture from "../board-browser-test-fixture.ts";

const PREBUILT_ENV = "ORCA_TEST_PREBUILT_BOARD_DIST";
const PROBE_ORIGIN = "http://orca-board-889.test/";
const STORAGE_KEY = "orca-889-context-isolation";
const STORED_VALUE = "from-earlier-context";
const viteBuildCalls = vi.hoisted((): unknown[] => []);
const tempDirs: string[] = [];

vi.mock("vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vite")>();
  return {
    ...actual,
    build: async (inlineConfig?: Parameters<typeof actual.build>[0]) => {
      viteBuildCalls.push(inlineConfig ?? null);
      return actual.build(inlineConfig);
    },
  };
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    if (!existsSync(dir)) continue;
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

type FixtureCall = (...args: readonly unknown[]) => Promise<unknown>;

function fixtureExport(name: string): FixtureCall {
  const value: unknown = Reflect.get(boardBrowserFixture, name);
  if (typeof value !== "function") {
    throw new Error(`board-browser-test-fixture.ts does not export ${name}() (#889)`);
  }
  return async (...args) => {
    const out: unknown = Reflect.apply(value, undefined, args);
    return await out;
  };
}

interface PrebuiltDist {
  readonly distDir: string;
  readonly prebuilt: boolean;
  readonly cleanup: () => Promise<void>;
}

async function resolvePrebuilt(...args: readonly unknown[]): Promise<PrebuiltDist> {
  const raw = await fixtureExport("resolvePrebuiltBoardDist")(...args);
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`resolvePrebuiltBoardDist() resolved to ${String(raw)} instead of an object`);
  }
  const distDir: unknown = Reflect.get(raw, "distDir");
  const prebuilt: unknown = Reflect.get(raw, "prebuilt");
  const cleanup: unknown = Reflect.get(raw, "cleanup");
  if (typeof distDir !== "string" || typeof prebuilt !== "boolean" || typeof cleanup !== "function") {
    throw new Error(`resolvePrebuiltBoardDist() resolved to an unexpected shape: ${JSON.stringify(raw)}`);
  }
  return {
    distDir,
    prebuilt,
    cleanup: async () => {
      const done: unknown = Reflect.apply(cleanup, raw, []);
      await done;
    },
  };
}

async function rejectionMessage(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

function makeBoardDir(withIndex: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-889-board-dist-"));
  tempDirs.push(dir);
  if (withIndex) writeFileSync(join(dir, "index.html"), "<!doctype html><title>orca-889 prebuilt</title>", "utf8");
  return dir;
}

function hasMethods(value: unknown, names: readonly string[]): boolean {
  return typeof value === "object" && value !== null && names.every((name) => typeof Reflect.get(value, name) === "function");
}

function isBrowser(value: unknown): value is Browser {
  return hasMethods(value, ["newContext", "contexts", "close", "isConnected"]);
}

function isBrowserContext(value: unknown): value is BrowserContext {
  return hasMethods(value, ["newPage", "route", "close", "browser"]);
}

async function sharedBrowser(): Promise<Browser> {
  const raw = await fixtureExport("getSharedBoardBrowser")();
  if (!isBrowser(raw)) throw new Error("getSharedBoardBrowser() did not resolve to a playwright Browser");
  return raw;
}

interface Visit {
  readonly context: BrowserContext;
  readonly stored: unknown;
  readonly closed: boolean;
}

/** 一次 withBoardBrowserContext：在同一个假域名上开页面，按需写 localStorage 键，读回它；记下 context 关没关。 */
async function visitProbeOrigin(writeKey: boolean): Promise<Visit> {
  const seen: { context?: BrowserContext; stored?: unknown; closed: boolean } = { closed: false };
  await fixtureExport("withBoardBrowserContext")(undefined, async (raw: unknown) => {
    if (!isBrowserContext(raw)) throw new Error("withBoardBrowserContext() did not pass a playwright BrowserContext");
    seen.context = raw;
    raw.once("close", () => { seen.closed = true; });
    await raw.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>orca-889</title>" }));
    const page = await raw.newPage();
    await page.goto(PROBE_ORIGIN);
    const key = JSON.stringify(STORAGE_KEY);
    const write = writeKey ? `localStorage.setItem(${key}, ${JSON.stringify(STORED_VALUE)});` : "";
    seen.stored = await page.evaluate(`(() => { ${write} return localStorage.getItem(${key}); })()`);
  });
  if (seen.context === undefined) throw new Error("withBoardBrowserContext() never ran the callback");
  return { context: seen.context, stored: seen.stored, closed: seen.closed };
}

describe("#889 AC3 resolvePrebuiltBoardDist() 校验预打包产物，埋错必红", () => {
  it("#889 AC3 变量指向含 index.html 的只读目录：原样返回该目录、prebuilt 为 true、cleanup 不删它、不调 vite build", async () => {
    const dir = makeBoardDir(true);
    chmodSync(join(dir, "index.html"), 0o444);
    chmodSync(dir, 0o555);
    const buildsBefore = viteBuildCalls.length;
    const result = await resolvePrebuilt({ env: { [PREBUILT_ENV]: dir } });
    expect({ distDir: realpathSync(result.distDir), prebuilt: result.prebuilt }).toEqual({ distDir: realpathSync(dir), prebuilt: true });
    await result.cleanup();
    expect(existsSync(join(dir, "index.html"))).toBe(true);
    expect(viteBuildCalls.length - buildsBefore).toBe(0);
  });

  it("#889 AC3 不传参数时用本次 e2e 运行设好的 ORCA_TEST_PREBUILT_BOARD_DIST：原样返回、prebuilt 为 true、不调 vite build", async () => {
    const fromEnv = process.env[PREBUILT_ENV];
    expect(fromEnv, `${PREBUILT_ENV} is not set in this e2e test process`).toBeTypeOf("string");
    const buildsBefore = viteBuildCalls.length;
    const result = await resolvePrebuilt();
    expect({ distDir: realpathSync(result.distDir), prebuilt: result.prebuilt }).toEqual({ distDir: realpathSync(fromEnv ?? ""), prebuilt: true });
    expect(viteBuildCalls.length - buildsBefore).toBe(0);
  });

  const BROKEN_DISTS = [
    {
      broken: "目录在、但 index.html 被删掉",
      make: (): string => {
        const dir = makeBoardDir(true);
        unlinkSync(join(dir, "index.html"));
        return dir;
      },
    },
    { broken: "指向不存在的路径", make: (): string => join(makeBoardDir(false), "no-such-board-dist") },
  ] as const;

  it.each(BROKEN_DISTS)("#889 AC3 埋错（$broken）：必须报错且错误说明变量、index.html 或该路径；允许回退打包也不静默回退、不调 vite build", async ({ make }) => {
    const resolveFn = fixtureExport("resolvePrebuiltBoardDist");
    const dir = make();
    const buildsBefore = viteBuildCalls.length;
    const message = await rejectionMessage(() => resolveFn({ env: { [PREBUILT_ENV]: dir }, allowFallbackBuild: true }));
    expect(message, `resolvePrebuiltBoardDist() accepted broken ${dir}`).not.toBeNull();
    expect([PREBUILT_ENV, "index.html", dir].some((part) => (message ?? "").includes(part)), message ?? "").toBe(true);
    expect(viteBuildCalls.length - buildsBefore).toBe(0);
  });
});

describe("#889 AC4 worker 级共享浏览器，每次新开隔离的 context", () => {
  it("#889 AC4 同一 worker 内两次 getSharedBoardBrowser() 拿到同一个连着的 Browser（只起一次 Chromium）", async () => {
    const first = await sharedBrowser();
    const second = await sharedBrowser();
    expect(second).toBe(first);
    expect(first.isConnected()).toBe(true);
  });

  it("#889 AC4 两次 withBoardBrowserContext 各在共享浏览器上新开 context、用完关掉；前一次写的 localStorage 后一次读不到", async () => {
    const browser = await sharedBrowser();
    const earlier = await visitProbeOrigin(true);
    const later = await visitProbeOrigin(false);
    expect({ earlier: earlier.stored, later: later.stored }).toEqual({ earlier: STORED_VALUE, later: null });
    expect(later.context).not.toBe(earlier.context);
    expect(earlier.context.browser()).toBe(browser);
    expect(later.context.browser()).toBe(browser);
    expect({ earlierClosed: earlier.closed, laterClosed: later.closed }).toEqual({ earlierClosed: true, laterClosed: true });
    expect(browser.contexts().filter((context) => context === earlier.context || context === later.context)).toEqual([]);
  });

  it("#889 AC4 手动 close() 掉共享浏览器后，下一次 withBoardBrowserContext 自动拉起新浏览器、照常能用", async () => {
    const before = await sharedBrowser();
    await before.close();
    expect(before.isConnected()).toBe(false);
    const visit = await visitProbeOrigin(true);
    const relaunched = visit.context.browser();
    expect(visit.stored).toBe(STORED_VALUE);
    expect(relaunched).not.toBe(before);
    expect(relaunched?.isConnected()).toBe(true);
    expect(await sharedBrowser()).toBe(relaunched);
  });
});

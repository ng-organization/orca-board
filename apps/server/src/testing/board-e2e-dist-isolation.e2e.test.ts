import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HerdrRpcError, openHerdrConnection } from "../adapters/herdr-connection.ts";
import { HerdrReadResultSchema, HerdrTerminalSchema } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";

// #755 R1 回归守卫：
// 1. 防止 board.e2e.test.ts 构建或删除仓库共用目录 apps/board/dist（否则与并行跑的验收测试产生竞态）；
//    本测试仅拦截外部依赖（vite 与 node:fs），绝不污染共用目录，也不 mock 项目自身模块。
// 2. 守住 board.e2e.test.ts 的假 herdr-core 协议细节：
//    - terminal.label 传 "" 时删除键，不留空字符串；
//    - terminal.read 查不存在的终端时返回 -32000（not_found）。

const SHARED_BOARD_DIST = resolve(import.meta.dirname, "../../../board/dist");
const tempProbeDirs: string[] = [];

function isInsidePath(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isInsideSharedBoardDist(candidate: string): boolean {
  return isInsidePath(SHARED_BOARD_DIST, candidate);
}

interface FakeHcProbeResult {
  readonly readMissingError: { readonly code: number; readonly data: unknown } | null;
  readonly labelPresentAfterSet: boolean;
  readonly labelPresentAfterClear: boolean;
}

const recordedBuildOutDirs = vi.hoisted((): string[] => []);
const blockedBuildOutDirs = vi.hoisted((): string[] => []);
const blockedRemovals = vi.hoisted((): string[] => []);
const sharedDistExistenceChecks = vi.hoisted((): string[] => []);
const fakeHcProbePromises: Promise<FakeHcProbeResult | null>[] = [];

function resolveBuildOutDir(config: unknown): string | null {
  if (typeof config !== "object" || config === null) return null;
  const root = "root" in config && typeof config.root === "string" ? config.root : process.cwd();
  const build = "build" in config && typeof config.build === "object" && config.build !== null ? config.build : null;
  const outDir = build !== null && "outDir" in build && typeof build.outDir === "string" ? build.outDir : "dist";
  return resolve(root, outDir);
}

vi.mock("vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vite")>();
  return {
    ...actual,
    build: async (inlineConfig?: Parameters<typeof actual.build>[0]) => {
      const outDir = resolveBuildOutDir(inlineConfig);
      if (outDir !== null) {
        recordedBuildOutDirs.push(outDir);
        if (isInsideSharedBoardDist(outDir)) {
          blockedBuildOutDirs.push(outDir);
          return [];
        }
      }
      return actual.build(inlineConfig);
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: Parameters<typeof actual.existsSync>[0]) => {
      if (typeof target === "string" && isInsideSharedBoardDist(target)) {
        sharedDistExistenceChecks.push(resolve(target));
      }
      return actual.existsSync(target);
    },
    rmSync: (target: Parameters<typeof actual.rmSync>[0], options?: Parameters<typeof actual.rmSync>[1]) => {
      if (typeof target === "string" && isInsideSharedBoardDist(target)) {
        blockedRemovals.push(resolve(target));
        return;
      }
      actual.rmSync(target, options);
    },
  };
});

function findConnectedFakeHcBin(): string | undefined {
  const psOutput = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const myPid = String(process.pid);
  for (const row of psOutput.split("\n")) {
    const tokens = row.trim().split(/\s+/u);
    if (tokens.length >= 4 && tokens[1] === myPid && tokens.at(-1) === "connect") {
      return tokens.at(-2);
    }
  }
  return undefined;
}

async function probeFakeHcProtocol(): Promise<FakeHcProbeResult | null> {
  const bin = findConnectedFakeHcBin();
  if (bin === undefined) return null;
  const probeDir = mkdtempSync(join(tmpdir(), "orca-board-e2e-proto-755-"));
  tempProbeDirs.push(probeDir);
  const conn = openHerdrConnection({
    bin,
    label: "probe-755-r1",
    env: {
      PATH: process.env["PATH"],
      HC_SESSION: "isolated-board-e2e-proto-755",
      XDG_RUNTIME_DIR: join(probeDir, "xdg-rt"),
      XDG_DATA_HOME: join(probeDir, "xdg-data"),
    },
    logger: createNoopLogger(),
  });
  try {
    let readMissingError: { readonly code: number; readonly data: unknown } | null = null;
    try {
      await conn.call("terminal.read", { terminal: "no-such-terminal", lines: 20 }, HerdrReadResultSchema, 2_000);
    } catch (err: unknown) {
      if (err instanceof HerdrRpcError) {
        readMissingError = { code: err.code, data: err.data };
      } else {
        throw err;
      }
    }
    const afterSet = await conn.call(
      "terminal.label",
      { terminal: "t1", labels: { "orca.r1-probe": "on" } },
      HerdrTerminalSchema,
      2_000,
    );
    const afterClear = await conn.call(
      "terminal.label",
      { terminal: "t1", labels: { "orca.r1-probe": "" } },
      HerdrTerminalSchema,
      2_000,
    );
    return {
      readMissingError,
      labelPresentAfterSet: Object.hasOwn(afterSet.labels, "orca.r1-probe"),
      labelPresentAfterClear: Object.hasOwn(afterClear.labels, "orca.r1-probe"),
    };
  } finally {
    await conn.close();
  }
}

describe("#755 R1 board.e2e.test.ts builds into an isolated temp dir without touching apps/board/dist", async () => {
  beforeAll(() => {
    const sendSignal = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
      if (signal === "SIGUSR1") {
        fakeHcProbePromises.push(probeFakeHcProtocol());
      }
      return sendSignal(pid, signal);
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
    while (tempProbeDirs.length > 0) {
      const dir = tempProbeDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  await import("../board.e2e.test.ts");

  it("never builds into, checks, or deletes shared apps/board/dist", () => {
    expect(recordedBuildOutDirs.length).toBeGreaterThan(0);
    expect(blockedBuildOutDirs).toEqual([]);
    expect(blockedRemovals).toEqual([]);
    expect(sharedDistExistenceChecks).toEqual([]);
    for (const outDir of recordedBuildOutDirs) {
      expect(isInsideSharedBoardDist(outDir)).toBe(false);
      expect(isInsidePath(tmpdir(), outDir)).toBe(true);
    }
  });

  it("fake herdr-core removes empty label keys and returns -32000 not_found for missing terminal.read", async () => {
    const probes = await Promise.all(fakeHcProbePromises);
    expect(probes.length).toBeGreaterThan(0);
    for (const probe of probes) {
      expect(probe).not.toBeNull();
      expect(probe?.labelPresentAfterSet).toBe(true);
      expect(probe?.labelPresentAfterClear).toBe(false);
      expect(probe?.readMissingError).toEqual({ code: -32000, data: { kind: "not_found" } });
    }
  });
});

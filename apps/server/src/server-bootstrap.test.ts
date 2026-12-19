import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_GITHUB_CLI_TIMEOUT_MS,
  MAX_GITHUB_CLI_TIMEOUT_MS,
  type GithubCliAdapter,
  type GithubCliAdapterOptions,
} from "./adapters/github-cli.ts";
import type { ProjectResolverPort } from "./adapters/project-resolver.ts";
import { loadServerConfig, startServer } from "./index.ts";
import { createGithubCiRuntime, loadServerOrchestrationConfig, resolveBoardStaticReader } from "./server-bootstrap.ts";
import type { BoardService } from "./service/board-service.ts";

const checkedBoardDirs = vi.hoisted((): { active: boolean; paths: string[] } => ({ active: false, paths: [] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: Parameters<typeof actual.existsSync>[0]) => {
      if (checkedBoardDirs.active) {
        if (typeof target === "string") checkedBoardDirs.paths.push(target);
        return false;
      }
      return actual.existsSync(target);
    },
  };
});

const DEFAULT_BOARD_DIST_DIR = resolve(import.meta.dirname, "../../board/dist");
const tempDirs: string[] = [];

beforeEach(() => {
  checkedBoardDirs.active = false;
  checkedBoardDirs.paths = [];
});

afterEach(() => {
  checkedBoardDirs.active = false;
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createUnusedBoardService(): BoardService {
  const unused = (): never => {
    throw new Error("BoardService method should not be invoked during runtime assembly");
  };
  return {
    start: unused,
    stop: unused,
    listAgents: unused,
    markAgentRead: unused,
    subscribeEvents: unused,
    listMachineStates: unused,
    pollMachinesOnce: unused,
    pruneExpiredCrashesOnce: unused,
    getAgentRuntime: unused,
    getTerminalRuntime: unused,
    notifyConversationUpdated: unused,
    onAgentLifecycleChange: unused,
    readTerminalScreen: unused,
    watchTerminalScreen: unused,
  };
}

function createUnusedProjectResolver(): ProjectResolverPort {
  return {
    resolveProject: () => Promise.reject(new Error("unused")),
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
}

function createStubGithubCliAdapter(): GithubCliAdapter {
  return {
    readJson: () => Promise.resolve({ ok: false, reason: "failed" }),
    readApi: () => Promise.resolve({ ok: false, reason: "failed" }),
    dispose: () => undefined,
  };
}

it("passes default 15_000 ms timeout to createGithubCliAdapter when githubCliTimeoutMs is omitted or undefined", () => {
  const seenOptions: GithubCliAdapterOptions[] = [];
  const factory = vi.fn((options: GithubCliAdapterOptions) => {
    seenOptions.push(options);
    return createStubGithubCliAdapter();
  });

  createGithubCiRuntime({
    boardService: createUnusedBoardService(),
    projectResolver: createUnusedProjectResolver(),
    createGithubCliAdapter: factory,
  });

  expect(factory).toHaveBeenCalledTimes(1);
  expect(seenOptions[0]?.timeoutMs).toBe(DEFAULT_GITHUB_CLI_TIMEOUT_MS);
  expect(seenOptions[0]?.timeoutMs).toBe(15_000);
});

it("forwards positive finite githubCliTimeoutMs to createGithubCliAdapter", () => {
  const seenOptions: GithubCliAdapterOptions[] = [];
  const factory = vi.fn((options: GithubCliAdapterOptions) => {
    seenOptions.push(options);
    return createStubGithubCliAdapter();
  });

  createGithubCiRuntime({
    boardService: createUnusedBoardService(),
    projectResolver: createUnusedProjectResolver(),
    createGithubCliAdapter: factory,
    githubCliTimeoutMs: 300,
  });

  expect(factory).toHaveBeenCalledTimes(1);
  expect(seenOptions[0]?.timeoutMs).toBe(300);
});

it("rejects invalid githubCliTimeoutMs in createGithubCiRuntime and startServer before creating lock or database files", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-gh-timeout-opt-"));
  tempDirs.push(root);
  const orcaHome = join(root, "orca-home");
  const factory = vi.fn(() => createStubGithubCliAdapter());

  for (const invalid of [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    MAX_GITHUB_CLI_TIMEOUT_MS + 1,
  ]) {
    expect(() =>
      createGithubCiRuntime({
        boardService: createUnusedBoardService(),
        projectResolver: createUnusedProjectResolver(),
        createGithubCliAdapter: factory,
        githubCliTimeoutMs: invalid,
      }),
    ).toThrow(RangeError);

    await expect(
      startServer({
        configOptions: { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0" } },
        createGithubCliAdapter: factory,
        githubCliTimeoutMs: invalid,
      }),
    ).rejects.toBeInstanceOf(RangeError);
  }

  expect(factory).not.toHaveBeenCalled();
  expect(existsSync(orcaHome)).toBe(false);
});

it("resolves boardDistDir with explicit option > ORCA_BOARD_DIST_DIR > default apps/board/dist fallback", () => {
  checkedBoardDirs.active = true;
  const checkedDirs = checkedBoardDirs.paths;

  expect(resolveBoardStaticReader({ configOptions: { env: {} } })).toBeUndefined();
  expect(checkedDirs.at(-1)).toBe(DEFAULT_BOARD_DIST_DIR);

  expect(resolveBoardStaticReader({ configOptions: { env: { ORCA_BOARD_DIST_DIR: "   " } } })).toBeUndefined();
  expect(checkedDirs.at(-1)).toBe(DEFAULT_BOARD_DIST_DIR);

  vi.stubEnv("ORCA_BOARD_DIST_DIR", "");
  expect(resolveBoardStaticReader()).toBeUndefined();
  expect(checkedDirs.at(-1)).toBe(DEFAULT_BOARD_DIST_DIR);

  expect(resolveBoardStaticReader({ configOptions: { env: { ORCA_BOARD_DIST_DIR: " /env/board-dist " } } })).toBeUndefined();
  expect(checkedDirs.at(-1)).toBe("/env/board-dist");

  expect(
    resolveBoardStaticReader({
      boardDistDir: " /opt/board-dist ",
      configOptions: { env: { ORCA_BOARD_DIST_DIR: "/env/board-dist" } },
    }),
  ).toBeUndefined();
  expect(checkedDirs.at(-1)).toBe("/opt/board-dist");

  const countBeforeBlank = checkedDirs.length;
  expect(
    resolveBoardStaticReader({
      boardDistDir: "   ",
      configOptions: { env: { ORCA_BOARD_DIST_DIR: "/env/board-dist" } },
    }),
  ).toBeUndefined();
  expect(checkedDirs.length).toBe(countBeforeBlank);
});

it("applies ORCA_ROLE_* overrides from process.env in loadServerOrchestrationConfig and updates version hash", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-role-env-"));
  tempDirs.push(root);
  const serverConfig = loadServerConfig({ env: { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0" } });
  const baseline = await loadServerOrchestrationConfig(serverConfig);
  vi.stubEnv("ORCA_ROLE_WORKER_MODEL", "gemini-helium-low");
  const overridden = await loadServerOrchestrationConfig(serverConfig);
  expect(overridden.roles.find((r) => r.id === "worker")?.model).toBe("gemini-helium-low");
  expect(overridden.version).not.toBe(baseline.version);
});

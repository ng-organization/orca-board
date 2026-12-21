import { describe, expect, it } from "vitest";
import { parsePracticeCliArgs } from "./cli.ts";
import { matchesScenarioExpectation } from "./evaluator.ts";
import { buildScratchNotesContent, buildSnackCalcFiles } from "./fixture.ts";
import {
  PRACTICE_SESSION_PREFIX,
  assertIsolatedHcEnv,
  assertPracticeRootOutsideRepo,
  buildIsolatedHcEnv,
  buildPracticeIsolationEnv,
  resolveDefaultPracticeRoot,
} from "./paths.ts";
import {
  ALL_PRACTICE_SCENARIOS,
  PRACTICE_UNREPRODUCIBLE_NOTES,
  buildScenarioLaunchArgv,
  resolveExpectedProjectName,
  selectPracticeScenarios,
} from "./scenarios.ts";
import type { PracticeWorkspaces } from "./types.ts";

describe("practice paths and isolation guards", () => {
  it("builds isolated ORCA_HOME and HC_SESSION strictly inside rootDir and strips owner vars", () => {
    const root = resolveDefaultPracticeRoot({}, "/tmp/practice-base");
    expect(root).toBe("/tmp/practice-base/orca-board-practice");

    const iso = buildPracticeIsolationEnv(root);
    expect(iso.hcSession.startsWith(PRACTICE_SESSION_PREFIX)).toBe(true);
    expect(iso.orcaHome).toBe(`${root}/orca-home`);
    expect(iso.orcaPort).toBeGreaterThanOrEqual(15000);
    expect(iso.orcaPort).toBeLessThan(30000);

    const hcEnv = buildIsolatedHcEnv(iso, {
      PATH: "/usr/bin",
      HC_TERMINAL_ID: "t1",
      HC_SOCKET: "/tmp/owner.sock",
      ORCA_OWNER_TOKEN: "secret-owner",
      ORCA_HOME: "/tmp/owner-orca",
    });
    expect(hcEnv["HC_TERMINAL_ID"]).toBeUndefined();
    expect(hcEnv["HC_SOCKET"]).toBeUndefined();
    expect(hcEnv["ORCA_OWNER_TOKEN"]).toBeUndefined();
    expect(hcEnv["HC_SESSION"]).toBe(iso.hcSession);
    expect(hcEnv["ORCA_HOME"]).toBe(iso.orcaHome);
    expect(() => {
      assertIsolatedHcEnv(hcEnv, iso);
    }).not.toThrow();
  });

  it("rejects practice root inside a git repository and catches isolation leaks", () => {
    const fakeGitSet = new Set(["/work/repo/.git"]);
    expect(() => {
      assertPracticeRootOutsideRepo("/work/repo/sub/practice", (p) => fakeGitSet.has(p));
    }).toThrow(/inside git repository/u);
    expect(() => {
      assertPracticeRootOutsideRepo("/tmp/outside-practice", (p) => fakeGitSet.has(p));
    }).not.toThrow();

    const iso = buildPracticeIsolationEnv("/tmp/outside-practice");
    expect(() => {
      assertIsolatedHcEnv({ HC_SESSION: iso.hcSession, HC_TERMINAL_ID: "t7" }, iso);
    }).toThrow(/HC_TERMINAL_ID/u);
  });

  it("keeps the herdr-core Unix socket path within POSIX sun_path limits even for deep rootDir", () => {
    const deepRoot =
      "/tmp/very-deep-acceptance-directory/nested-run-2026-12-07/orca-practice-live-verify-999999";
    const iso = buildPracticeIsolationEnv(deepRoot);
    const sockPath = `${iso.hcXdgRuntimeDir}/herdr-core/${iso.hcSession}.sock`;
    expect(Buffer.byteLength(sockPath, "utf8")).toBeLessThanOrEqual(96);
  });
});

describe("practice short socket dir fallback", () => {
  it("prefers ORCA_SHORT_SOCKET_DIR before /tmp when rootDir and tmpdir exceed the Unix socket limit", () => {
    const deepRoot =
      "/tmp/very-deep-acceptance-directory/nested-run-2026-12-07/orca-practice-live-verify-999999";
    const deepTmp =
      "/tmp/orca-test-run-12345-abcdef/files/orca-test-file-ghijkl/tmp";
    const shortSocketDir = "/tmp/orca-s-12345-xyz";

    const iso = buildPracticeIsolationEnv(
      deepRoot,
      { ORCA_SHORT_SOCKET_DIR: shortSocketDir },
      deepTmp,
    );
    expect(iso.hcXdgRuntimeDir).toBe(`${shortSocketDir}/${iso.hcSession}`);
    expect(() => {
      assertIsolatedHcEnv(buildIsolatedHcEnv(iso, {}), iso);
    }).not.toThrow();

    const emptyIso = buildPracticeIsolationEnv(deepRoot, { ORCA_SHORT_SOCKET_DIR: "   " }, deepTmp);
    expect(emptyIso.hcXdgRuntimeDir).toBe(`/tmp/${emptyIso.hcSession}`);

    const relativeIso = buildPracticeIsolationEnv(
      deepRoot,
      { ORCA_SHORT_SOCKET_DIR: "relative/short-sock" },
      deepTmp,
    );
    expect(relativeIso.hcXdgRuntimeDir).toBe(`/tmp/${relativeIso.hcSession}`);

    const tooLongIso = buildPracticeIsolationEnv(
      deepRoot,
      {
        ORCA_SHORT_SOCKET_DIR:
          "/tmp/very-long-short-socket-override-directory-exceeding-unix-sun-path-limit",
      },
      deepTmp,
    );
    expect(tooLongIso.hcXdgRuntimeDir).toBe(`/tmp/${tooLongIso.hcSession}`);
  });
});

describe("practice scenario catalog, fixture content, and launch args", () => {
  it("covers all required statuses and all three workspace types without real data", () => {
    expect(ALL_PRACTICE_SCENARIOS).toHaveLength(19);
    const statuses = new Set(ALL_PRACTICE_SCENARIOS.map((s) => s.scenarioKind));
    expect(statuses.size).toBe(10);
    expect(PRACTICE_UNREPRODUCIBLE_NOTES).toHaveLength(1);
    expect(PRACTICE_UNREPRODUCIBLE_NOTES[0]?.provider).toBe("agy");

    const workspaces: PracticeWorkspaces = {
      runId: "abcd1234",
      runDir: "/tmp/p/runs/abcd1234",
      repoDir: "/tmp/p/runs/abcd1234/snack-calc",
      worktreeDir: "/tmp/p/runs/abcd1234/snack-calc-wt",
      outsideDir: "/tmp/p/runs/abcd1234/scratch-notes",
      repoProjectName: "snack-calc",
      outsideProjectName: "scratch-notes",
    };
    expect(resolveExpectedProjectName(workspaces, "repo")).toBe("snack-calc");
    expect(resolveExpectedProjectName(workspaces, "worktree")).toBe("snack-calc");
    expect(resolveExpectedProjectName(workspaces, "outside")).toBe("scratch-notes");

    expect(buildSnackCalcFiles().length).toBeGreaterThanOrEqual(4);
    expect(buildScratchNotesContent()).toContain("scratch-notes");
  });
});

describe("practice launch args and CLI arg parsing", () => {
  it("builds accurate provider launch args and evaluates terminal expectations", () => {
    const iso = buildPracticeIsolationEnv("/tmp/orca-unit-args");
    const claudeLogin = selectPracticeScenarios({
      providers: ["claude_code"],
      scenarioKinds: ["waiting_login"],
    })[0];
    if (claudeLogin === undefined) {
      throw new Error("Expected claude_code waiting_login scenario to exist.");
    }

    const argv = buildScenarioLaunchArgv({
      spec: claudeLogin,
      isolation: iso,
      cwd: "/tmp/orca-unit-args/runs/r1/snack-calc",
      originalXdgDataHome: "/u/.local/share",
      authStubBaseUrl: "http://127.0.0.1:45678",
    });
    expect(argv).toContain("ANTHROPIC_BASE_URL=http://127.0.0.1:45678");
    expect(argv).toContain("--safe-mode");
    expect(argv).toContain("claude");

    expect(
      matchesScenarioExpectation(claudeLogin, {
        address: "t1",
        state: "live",
        reported: true,
        turn: 1,
        status: { app: "claude-code", state: "blocked", kind: "auth" },
      }),
    ).toBe(true);
  });

  it("parses valid and invalid CLI invocations cleanly", () => {
    const up = parsePracticeCliArgs([
      "up",
      "--dir",
      "/tmp/custom-p",
      "--providers",
      "claude_code",
      "--scenarios",
      "idle,working",
      "--no-launch",
      "--json",
    ]);
    expect(up.ok).toBe(true);

    const bad = parsePracticeCliArgs(["up", "--providers", "unknown_ai"]);
    expect(bad.ok).toBe(false);
  });
});

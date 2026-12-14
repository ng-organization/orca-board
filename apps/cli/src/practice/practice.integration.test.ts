import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterEach, describe, expect, it } from "vitest";
import { createPracticeFixture } from "./fixture.ts";
import { createDefaultHcDriver } from "./hc-driver.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeExecutableScript(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(filePath, 0o755);
}

interface FakeShimGit {
  readonly realGit: string;
  readonly fakeBinDir: string;
  readonly callLogPath: string;
}

function createFakeGuardShimGit(sandboxDir: string, originalPath: string): FakeShimGit {
  const realGit = resolveNonShimGitBinary("git", { PATH: originalPath });
  if (!isAbsolute(realGit)) {
    throw new Error(`Expected absolute non-shim git path, got: ${realGit}`);
  }
  const fakeBinDir = join(sandboxDir, "fake-bin");
  const callLogPath = join(sandboxDir, "fake-git.log");
  mkdirSync(fakeBinDir, { recursive: true });
  writeExecutableScript(
    join(fakeBinDir, "git"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${shellQuote(callLogPath)}`,
      'for arg in "$@"; do',
      '  case "$arg" in',
      "    -c|-c?*)",
      '      printf "fake shim rejected disallowed -c: %s\\n" "$*" >&2',
      "      exit 1",
      "      ;;",
      "  esac",
      "done",
      "unset GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM",
      `exec ${shellQuote(realGit)} "$@"`,
      "",
    ].join("\n"),
  );
  return { realGit, fakeBinDir, callLogPath };
}

interface DecoyGitDirs {
  readonly decoyHome: string;
  readonly decoyXdgConfig: string;
}

function createDecoyGitDirs(sandboxDir: string): DecoyGitDirs {
  const decoyHome = join(sandboxDir, "decoy-home");
  const decoyXdgConfig = join(sandboxDir, "decoy-xdg-config");
  const hooksDir = join(decoyHome, "hooks");
  const excludesFile = join(decoyHome, "global-ignore");
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(join(decoyXdgConfig, "git"), { recursive: true });
  writeExecutableScript(
    join(hooksDir, "pre-commit"),
    "#!/bin/sh\necho 'decoy global pre-commit hook triggered' >&2\nexit 1\n",
  );
  writeFileSync(excludesFile, "*.mjs\n", "utf8");

  const gitConfig = [
    "[core]",
    `\thooksPath = ${hooksDir.replaceAll("\\", "/")}`,
    `\texcludesFile = ${excludesFile.replaceAll("\\", "/")}`,
    "[user]",
    "\tname = Decoy Global User",
    "\temail = decoy-user@example.invalid",
    "[author]",
    "\tname = Decoy Global Author",
    "\temail = decoy-author@example.invalid",
    "[committer]",
    "\tname = Decoy Global Committer",
    "\temail = decoy-committer@example.invalid",
    "",
  ].join("\n");
  writeFileSync(join(decoyHome, ".gitconfig"), gitConfig, "utf8");
  writeFileSync(join(decoyXdgConfig, "git", "config"), gitConfig, "utf8");
  return { decoyHome, decoyXdgConfig };
}

async function runCleanRealGit(
  realGit: string,
  cwd: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFileAsync(realGit, ["-C", cwd, ...args], {
    timeout: 5000,
    env: {
      PATH: dirname(realGit),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      LC_ALL: "C",
    },
  });
  return stdout.trim();
}

function restoreProcessEnv(
  savedPath: string | undefined,
  savedHome: string | undefined,
  savedXdgConfigHome: string | undefined,
): void {
  if (savedPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = savedPath;
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  if (savedXdgConfigHome === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = savedXdgConfigHome;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("practice fixture and loopback auth stub integration", () => {
  it("creates a real git repo, shared-common-dir worktree, passing mini-program, and non-git folder", async () => {
    const root = makeTempDir("orca-practice-int-");
    const ws = await createPracticeFixture({ rootDir: root, runId: "int001" });

    const repoCommon = await execFileAsync(
      "git",
      ["-C", ws.repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeout: 5000 },
    );
    const wtCommon = await execFileAsync(
      "git",
      ["-C", ws.worktreeDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeout: 5000 },
    );
    expect(wtCommon.stdout.trim()).toBe(repoCommon.stdout.trim());

    let outsideIsGit = true;
    try {
      await execFileAsync("git", ["-C", ws.outsideDir, "rev-parse", "--git-dir"], {
        timeout: 5000,
      });
    } catch (err: unknown) {
      if (err instanceof Error) {
        outsideIsGit = false;
      } else {
        throw err;
      }
    }
    expect(outsideIsGit).toBe(false);

    const testOut = await execFileAsync(process.execPath, ["--test"], {
      cwd: ws.repoDir,
      timeout: 5000,
    });
    expect(testOut.stdout).toContain("splits bill evenly with tip");

    const readme = readFileSync(join(ws.repoDir, "README.md"), "utf8");
    expect(readme).not.toContain("/home/");
    expect(readme).toContain("Snack Calc");
  });

  it("serves HTTP 401 authentication_error on loopback auth stub and closes cleanly", async () => {
    const driver = createDefaultHcDriver();
    const stub = await driver.startLoopbackAuthStub();
    try {
      expect(stub.baseUrl.startsWith("http://127.0.0.1:")).toBe(true);
      const response = await fetch(`${stub.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test" }),
      });
      expect(response.status).toBe(401);
      const body = await response.text();
      expect(body).toContain("authentication_error");
    } finally {
      await stub.close();
    }
  });
});

describe("practice fixture isolation under guard shim environment stripping (#293)", () => {
  it("ignores decoy HOME/XDG_CONFIG_HOME hooks, excludesFile, and identities when shim strips GIT_CONFIG_GLOBAL/NOSYSTEM", async () => {
    const sandboxDir = makeTempDir("orca-practice-shim293-");
    const savedPath = process.env["PATH"];
    const savedHome = process.env["HOME"];
    const savedXdgConfigHome = process.env["XDG_CONFIG_HOME"];
    const shim = createFakeGuardShimGit(sandboxDir, savedPath ?? "");
    const decoy = createDecoyGitDirs(sandboxDir);

    let repoDir: string;
    try {
      process.env["PATH"] = `${shim.fakeBinDir}${delimiter}${savedPath ?? ""}`;
      process.env["HOME"] = decoy.decoyHome;
      process.env["XDG_CONFIG_HOME"] = decoy.decoyXdgConfig;
      const ws = await createPracticeFixture({
        rootDir: join(sandboxDir, "practice-root"),
        runId: "shim293",
      });
      repoDir = ws.repoDir;
    } finally {
      restoreProcessEnv(savedPath, savedHome, savedXdgConfigHome);
    }

    const recordedCalls = readFileSync(shim.callLogPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(recordedCalls.length).toBeGreaterThan(0);

    const committedFiles = (
      await runCleanRealGit(shim.realGit, repoDir, [
        "ls-tree",
        "-r",
        "--name-only",
        "HEAD",
      ])
    ).split("\n");
    expect(committedFiles).toContain("src/calc.mjs");
    expect(committedFiles).toContain("test/calc.test.mjs");

    const identities = (
      await runCleanRealGit(shim.realGit, repoDir, [
        "log",
        "-1",
        "--format=%an <%ae>%n%cn <%ce>",
        "HEAD",
      ])
    ).split("\n");
    expect(identities).toEqual([
      "Practice Bot <practice@example.invalid>",
      "Practice Bot <practice@example.invalid>",
    ]);
  });
});

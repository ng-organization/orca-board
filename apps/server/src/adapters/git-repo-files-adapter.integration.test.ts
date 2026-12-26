import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { writeFakeHc } from "../agent-slash-commands-fakes-test-fixture.ts";
import { listGitRepoFiles, resolveGitRepoRoot, type ListGitRepoFilesResult } from "./git-repo-files-adapter.ts";
import { createHerdrClient } from "./herdr-client.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "orca-test",
  GIT_COMMITTER_NAME: "orca-test",
  GIT_AUTHOR_EMAIL: "",
  GIT_COMMITTER_EMAIL: "",
};

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
  }).trim();
}

function writeFile(root: string, rel: string, body = "x\n"): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body, "utf8");
}

function buildRepoWithDeletedAndSubmodule(sandboxRoot: string): string {
  const subRepo = join(sandboxRoot, "sub-origin");
  mkdirSync(subRepo, { recursive: true });
  runGit(subRepo, ["init", "-q"]);
  writeFile(subRepo, "sub-file.txt", "sub\n");
  runGit(subRepo, ["add", "-A"]);
  runGit(subRepo, ["commit", "-q", "-m", "sub init"]);
  const subHead = runGit(subRepo, ["rev-parse", "HEAD"]);

  const mainRepo = join(sandboxRoot, "main-repo");
  mkdirSync(mainRepo, { recursive: true });
  runGit(mainRepo, ["init", "-q"]);
  writeFile(mainRepo, ".gitignore", "*.log\n");
  writeFile(mainRepo, "keep.txt");
  writeFile(mainRepo, "src/app.ts");
  writeFile(mainRepo, "deleted-after-commit.txt");
  runGit(mainRepo, ["add", "-A"]);
  runGit(mainRepo, ["update-index", "--add", "--cacheinfo", `160000,${subHead},vendor/sub`]);
  runGit(mainRepo, ["commit", "-q", "-m", "initial commit with submodule"]);

  writeFile(mainRepo, "vendor/sub/inside.txt", "inside\n");
  unlinkSync(join(mainRepo, "deleted-after-commit.txt"));
  writeFile(mainRepo, "fresh.md");
  writeFile(mainRepo, "ignored.log");
  return mainRepo;
}

function createFakeBox2Client(sandboxRoot: string): HerdrClientPort {
  const hcBin = join(sandboxRoot, "fake-hc");
  writeFakeHc(hcBin, {
    coreName: "local-core",
    terminals: [],
    machines: [
      {
        name: "box2",
        target: "ssh",
        id: "box2-core-id",
        host: "box2.invalid",
        session: "box2",
        version: "0.1.23",
        state: "connected",
      },
    ],
    execLog: join(sandboxRoot, "exec.jsonl"),
  });
  return createHerdrClient({
    bin: hcBin,
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 5_000,
    logger: createNoopLogger(),
  });
}

function sortedOkPaths(result: ListGitRepoFilesResult): readonly string[] {
  expect(result.ok).toBe(true);
  return result.ok ? [...result.paths].sort() : [];
}

it("excludes disk-deleted tracked files and gitlink submodules consistently on local and remote machines", async () => {
  const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), "orca-514-git-int-")));
  const logger = createNoopLogger();
  const herdrClient = createFakeBox2Client(sandboxRoot);
  try {
    const repoRoot = buildRepoWithDeletedAndSubmodule(sandboxRoot);
    const expected = [".gitignore", "fresh.md", "keep.txt", "src/app.ts"].sort();

    const localTarget = { herdrClient, machineName: null, machineCode: LOCAL_MACHINE_CODE, cwd: repoRoot, timeoutSeconds: 5, logger };
    const remoteTarget = { herdrClient, machineName: "box2", machineCode: "m2", cwd: repoRoot, timeoutSeconds: 5, logger };

    expect(await resolveGitRepoRoot({ ...localTarget, cwd: join(repoRoot, "src") })).toEqual({ ok: true, root: repoRoot });
    expect(await resolveGitRepoRoot({ ...remoteTarget, cwd: join(repoRoot, "src") })).toEqual({ ok: true, root: repoRoot });

    const localPaths = sortedOkPaths(await listGitRepoFiles(localTarget));
    const remotePaths = sortedOkPaths(await listGitRepoFiles(remoteTarget));
    expect(localPaths).toEqual(expected);
    expect(remotePaths).toEqual(expected);
  } finally {
    await herdrClient.close();
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

it("reports terminal_cwd_unavailable on both local and remote machines when working directory does not exist", async () => {
  const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), "orca-514-git-cwd-")));
  const logger = createNoopLogger();
  const herdrClient = createFakeBox2Client(sandboxRoot);
  try {
    const missingDir = join(sandboxRoot, "does-not-exist");
    expect(
      await resolveGitRepoRoot({
        herdrClient,
        machineName: null,
        machineCode: LOCAL_MACHINE_CODE,
        cwd: missingDir,
        timeoutSeconds: 5,
        logger,
      }),
    ).toEqual({ ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "terminal_cwd_unavailable" });

    expect(
      await resolveGitRepoRoot({
        herdrClient,
        machineName: "box2",
        machineCode: "m2",
        cwd: missingDir,
        timeoutSeconds: 5,
        logger,
      }),
    ).toEqual({ ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "terminal_cwd_unavailable" });
  } finally {
    await herdrClient.close();
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

it("truncates local ls-files output at 24 MiB, terminates fake git with SIGTERM, and keeps only complete entries", async () => {
  const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), "orca-2121-git-trunc-")));
  const binDir = join(sandboxRoot, "bin");
  mkdirSync(binDir, { recursive: true });
  const fakeGit = join(binDir, "git");
  const entryPadLength = 985;
  const totalBytes = 25 * 1024 * 1024;
  const emittedCount = Math.ceil(totalBytes / 1000);
  const fullEntryRe = /^f-\d{6}-a{985}\.ts$/u;
  const fakeGitScript = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'if (process.argv[2] !== "ls-files") process.exit(1);',
    `const pad = "a".repeat(${String(entryPadLength)});`,
    `const chunks = [];`,
    `for (let i = 0; i < ${String(emittedCount)}; i += 1) {`,
    "  chunks.push(Buffer.from(`? f-${String(i).padStart(6, \"0\")}-${pad}.ts\\0`));",
    "}",
    "const payload = Buffer.concat(chunks);",
    "let offset = 0;",
    "try {",
    "  while (offset < payload.length) {",
    "    offset += fs.writeSync(1, payload, offset, Math.min(65536, payload.length - offset));",
    "  }",
    "} catch (err) {",
    '  if (err && err.code === "EPIPE") process.exit(2);',
    "  throw err;",
    "}",
    "setTimeout(() => { process.exit(2); }, 5_000);",
    "",
  ].join("\n");
  writeFileSync(fakeGit, fakeGitScript, "utf8");
  chmodSync(fakeGit, 0o755);

  const herdrClient = createFakeBox2Client(sandboxRoot);
  vi.stubEnv("PATH", [binDir, process.env["PATH"] ?? ""].join(delimiter));
  try {
    const result = await listGitRepoFiles({
      herdrClient,
      machineName: null,
      machineCode: LOCAL_MACHINE_CODE,
      cwd: sandboxRoot,
      timeoutSeconds: 10,
      logger: createNoopLogger(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok result");
    expect(result.indexTruncated).toBe(true);
    expect(result.paths.length).toBeGreaterThan(0);
    expect(result.paths.length).toBeLessThan(emittedCount);
    expect(result.paths.every((entry) => fullEntryRe.test(entry))).toBe(true);
    expect(
      result.paths.every(
        (entry, index) => entry === `f-${String(index).padStart(6, "0")}-${"a".repeat(entryPadLength)}.ts`,
      ),
    ).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await herdrClient.close();
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

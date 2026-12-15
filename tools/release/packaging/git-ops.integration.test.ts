import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { resolveGitCommitSha, streamGitArchiveToDirectory } from "./git-ops.ts";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const chmodRestorePaths: string[] = [];

async function restoreDirModeIfPresent(target: string): Promise<void> {
  try {
    await chmod(target, 0o755);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return;
    }
    throw err;
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (chmodRestorePaths.length > 0) {
    const target = chmodRestorePaths.pop();
    if (target !== undefined) await restoreDirModeIfPresent(target);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createStandaloneGitRepo(): Promise<{
  readonly repoDir: string;
  readonly headSha: string;
}> {
  const dir = await makeTempDir("orca-git-ops-repo-");
  const repoDir = join(dir, "repo");
  await mkdir(join(repoDir, "nested"), { recursive: true });
  await writeFile(join(repoDir, "nested/hello.txt"), "clean-export\n", "utf8");
  await writeFile(join(repoDir, "payload.bin"), randomBytes(512 * 1024));

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Orca Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Orca Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  await execFileAsync("git", ["init", "-q"], { cwd: repoDir, env: gitEnv });
  await execFileAsync("git", ["add", "."], { cwd: repoDir, env: gitEnv });
  await execFileAsync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], {
    cwd: repoDir,
    env: gitEnv,
  });
  const headSha = await resolveGitCommitSha(repoDir, "HEAD");
  return { repoDir, headSha };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    if (err instanceof Error && "code" in err && err.code === "EPERM") return true;
    throw err;
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

it("streamGitArchiveToDirectory exports a clean commit tree and surfaces real git or tar stderr diagnostics on failure", async () => {
  const { repoDir, headSha } = await createStandaloneGitRepo();
  const workDir = await makeTempDir("orca-git-ops-out-");
  const okDest = join(workDir, "extracted");

  await streamGitArchiveToDirectory(repoDir, headSha, okDest);
  expect(await readFile(join(okDest, "nested/hello.txt"), "utf8")).toBe("clean-export\n");

  const missingSha = "deadbeef".repeat(5);
  const badShaDest = join(workDir, "bad-sha");
  await expect(streamGitArchiveToDirectory(repoDir, missingSha, badShaDest)).rejects.toThrow(
    new RegExp(`git archive ${missingSha} 执行失败（code=128）：fatal:`, "u"),
  );
  await rm(badShaDest, { recursive: true, force: false });
  await expect(lstat(badShaDest)).rejects.toThrow();

  const readOnlyDest = join(workDir, "readonly");
  await mkdir(readOnlyDest, { recursive: true });
  await chmod(readOnlyDest, 0o555);
  chmodRestorePaths.push(readOnlyDest);

  await expect(streamGitArchiveToDirectory(repoDir, headSha, readOnlyDest)).rejects.toThrow(
    /tar -xf 执行失败（code=[1-9]\d*）：/u,
  );
  await chmod(readOnlyDest, 0o755);
  await rm(readOnlyDest, { recursive: true, force: false });
  await expect(lstat(readOnlyDest)).rejects.toThrow();
});

it("terminates and awaits surviving git peer and surfaces tar stderr over pipeline EPIPE when tar fails early", async () => {
  const { repoDir, headSha } = await createStandaloneGitRepo();
  const workDir = await makeTempDir("orca-git-ops-tar-err-");
  const basePath = process.env["PATH"] ?? "";
  const fakeBin = join(workDir, "bin-tar-fails");
  const gitPidFile = join(workDir, "git.pid");
  const destDir = join(workDir, "dest");

  await mkdir(fakeBin, { recursive: true });
  await writeFile(
    join(fakeBin, "git"),
    [
      `#!${process.execPath}`,
      'const { writeFileSync } = require("node:fs");',
      `writeFileSync(${JSON.stringify(gitPidFile)}, String(process.pid));`,
      "setInterval(() => {}, 60000);",
      "const block = Buffer.alloc(65536, 0x41);",
      'process.stdout.on("error", () => {});',
      "const pump = () => { while (process.stdout.write(block)) {} };",
      'process.stdout.on("drain", pump);',
      "pump();",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await writeFile(
    join(fakeBin, "tar"),
    [
      `#!${process.execPath}`,
      'process.stdin.once("data", () => {',
      '  process.stderr.write("tar: simulated write failure on destination\\n");',
      "  process.stdin.destroy();",
      "  process.exit(2);",
      "});",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  vi.stubEnv("PATH", `${fakeBin}${delimiter}${basePath}`);
  await expect(streamGitArchiveToDirectory(repoDir, headSha, destDir)).rejects.toThrow(
    "tar -xf 执行失败（code=2）：tar: simulated write failure on destination",
  );
  const gitPid = Number((await readFile(gitPidFile, "utf8")).trim());
  expect(Number.isInteger(gitPid) && gitPid > 0).toBe(true);
  expect(isProcessAlive(gitPid)).toBe(false);
  await rm(destDir, { recursive: true, force: false });
  await expect(lstat(destDir)).rejects.toThrow();
});

it("terminates and awaits surviving tar peer and surfaces git stderr when git archive fails early", async () => {
  const { repoDir } = await createStandaloneGitRepo();
  const workDir = await makeTempDir("orca-git-ops-git-err-");
  const basePath = process.env["PATH"] ?? "";
  const fakeBin = join(workDir, "bin-git-fails");
  const tarPidFile = join(workDir, "tar.pid");
  const destDir = join(workDir, "dest");
  const missingSha = "deadbeef".repeat(5);

  await mkdir(fakeBin, { recursive: true });
  await writeFile(
    join(fakeBin, "tar"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$$" > ${shellQuote(tarPidFile)}`,
      `exec ${shellQuote(process.execPath)} -e 'setInterval(() => {}, 60000)'`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await writeFile(
    join(fakeBin, "git"),
    [
      `#!${process.execPath}`,
      'const { existsSync } = require("node:fs");',
      `const pidFile = ${JSON.stringify(tarPidFile)};`,
      "const poll = setInterval(() => {",
      "  if (!existsSync(pidFile)) return;",
      "  clearInterval(poll);",
      `  process.stderr.write("fatal: Not a valid object name ${missingSha}\\n");`,
      "  process.exit(128);",
      "}, 5);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  vi.stubEnv("PATH", `${fakeBin}${delimiter}${basePath}`);
  await expect(streamGitArchiveToDirectory(repoDir, missingSha, destDir)).rejects.toThrow(
    `git archive ${missingSha} 执行失败（code=128）：fatal: Not a valid object name ${missingSha}`,
  );
  const tarPid = Number((await readFile(tarPidFile, "utf8")).trim());
  expect(Number.isInteger(tarPid) && tarPid > 0).toBe(true);
  expect(isProcessAlive(tarPid)).toBe(false);
  await rm(destDir, { recursive: true, force: false });
  await expect(lstat(destDir)).rejects.toThrow();
});

it("resolves cleanly and reaps git process when bsdtar closes stdin early with code 0 while git is still writing", async () => {
  const { repoDir, headSha } = await createStandaloneGitRepo();
  const workDir = await makeTempDir("orca-git-ops-bsdtar-early-");
  const basePath = process.env["PATH"] ?? "";
  const fakeBin = join(workDir, "bin-bsdtar-early");
  const gitPidFile = join(workDir, "git.pid");
  const destDir = join(workDir, "dest");

  await mkdir(fakeBin, { recursive: true });
  await writeFile(
    join(fakeBin, "git"),
    [
      `#!${process.execPath}`,
      'const { writeFileSync } = require("node:fs");',
      `writeFileSync(${JSON.stringify(gitPidFile)}, String(process.pid));`,
      "const block = Buffer.alloc(65536, 0x00);",
      'process.stdout.on("error", (err) => {',
      '  process.exit(err && err.code === "EPIPE" ? 141 : 1);',
      "});",
      "const pump = () => { while (process.stdout.write(block)) {} };",
      'process.stdout.on("drain", pump);',
      "pump();",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await writeFile(
    join(fakeBin, "tar"),
    [
      `#!${process.execPath}`,
      'const { writeFileSync } = require("node:fs");',
      'const { join } = require("node:path");',
      'process.stdin.once("data", () => {',
      `  writeFileSync(join(${JSON.stringify(destDir)}, "extracted.txt"), "bsdtar-ok\\n");`,
      "  process.stdin.destroy();",
      "  process.exit(0);",
      "});",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  vi.stubEnv("PATH", `${fakeBin}${delimiter}${basePath}`);
  await streamGitArchiveToDirectory(repoDir, headSha, destDir);
  expect(await readFile(join(destDir, "extracted.txt"), "utf8")).toBe("bsdtar-ok\n");
  const gitPid = Number((await readFile(gitPidFile, "utf8")).trim());
  expect(Number.isInteger(gitPid) && gitPid > 0).toBe(true);
  expect(isProcessAlive(gitPid)).toBe(false);
});

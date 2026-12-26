import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeFakeGitConfig, writeFakeGitConfigSync } from "./fake-git-home.ts";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-fake-git-home-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readHelpersFromFile(configPath: string): string[] {
  const res = spawnSync("git", ["config", "--file", configPath, "--get-all", "credential.helper"], {
    encoding: "utf8",
  });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.replace(/\n$/u, "").split("\n");
}

it("prepends an empty credential.helper reset before custom config (async and sync)", async () => {
  const base = makeDir();
  const asyncHome = join(base, "async-home");
  const syncHome = join(base, "sync-home");
  mkdirSync(asyncHome);
  mkdirSync(syncHome);

  const asyncPath = await writeFakeGitConfig(asyncHome, "[credential]\n\thelper = local-only");
  expect(readHelpersFromFile(asyncPath)).toEqual(["", "local-only"]);
  expect(readFileSync(asyncPath, "utf8").endsWith("\n")).toBe(true);

  const syncPath = writeFakeGitConfigSync(syncHome);
  expect(readHelpersFromFile(syncPath)).toEqual([""]);
});

// #1388 停后台时还在认项目：stop() 返回以后没有 git 还在跑，也不再起新的。用真的本机 git，外面包一层让它慢下来并记账。
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { startServer } from "../index.ts";
import { makeTempDir, stopScenes, worker } from "../service/board-queue-lag-test-fixture.ts";
import { SlowCore, createRemoteAwareLocator } from "./server-opening-core-test-fixture.ts";

const COMMAND_MS = 300;

afterEach(async () => {
  vi.unstubAllEnvs();
  await stopScenes();
});

it("认到一半时停：停完没有 git 还在跑，之后也不起新的", async () => {
  const root = makeTempDir();
  const repo = join(root, "repo");
  const cwd = join(repo, "src");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "parts"));
  const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  execFileSync(git, ["init", "--quiet", repo]);
  const log = join(root, "git.log");
  writeFileSync(log, "");
  const seconds = String(COMMAND_MS / 1_000);
  writeFileSync(join(root, "bin", "git"), `#!/bin/sh\necho start >> "${log}"\nsleep ${seconds}\n"${git}" "$@"\ncode=$?\necho end >> "${log}"\nexit $code\n`);
  chmodSync(join(root, "bin", "git"), 0o755);
  vi.stubEnv("PATH", `${join(root, "bin")}:${process.env["PATH"] ?? ""}`);
  const count = (word: string): number => readFileSync(log, "utf8").split("\n").filter((line) => line === word).length;

  const server = await startServer({
    herdrClient: new SlowCore([], [worker("t1", { cwd })]), sessionLocator: createRemoteAwareLocator(new SlowCore([], []), new Map()),
    logger: createNoopLogger(), servicePartsDir: join(root, "parts"),
    configOptions: { env: { PATH: process.env["PATH"], HOME: join(root, "home"), ORCA_HOME: join(root, "orca"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: join(root, "none") } },
  });
  await vi.waitFor(() => { expect(count("start")).toBeGreaterThan(0); }, { interval: 10 });
  await server.stop();
  const started = count("start");
  expect(count("end"), "stop() 返回时还在跑的").toBe(started);
  await pause(COMMAND_MS * 3);
  expect(count("start"), "stop() 返回以后又起的").toBe(started);
});

// #1388 停后台时还在认项目：stop() 返回以后没有 git 还在跑，也不再起新的。用真的本机 git，外面包一层让它慢下来并记账。
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { startServer } from "../index.ts";
import { makeTempDir, stopScenes, worker } from "../service/board-queue-lag-test-fixture.ts";
import { SlowCore, createRemoteAwareLocator } from "./server-opening-core-test-fixture.ts";

const COMMAND_SECONDS = "0.3";

const children = (): number => process.getActiveResourcesInfo().filter((kind) => kind === "ProcessWrap").length;
/** 让退出了的子进程把句柄收掉；不等时间，只让事件循环转几圈。 */
async function turns(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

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
  const gitPath = join(root, "bin", "git");
  const gitTmp = `${gitPath}.${String(process.pid)}.tmp`;
  writeFileSync(gitTmp, `#!/bin/sh\necho start >> "${log}"\nsleep ${COMMAND_SECONDS}\n"${git}" "$@"\ncode=$?\necho end >> "${log}"\nexit $code\n`);
  chmodSync(gitTmp, 0o755);
  renameSync(gitTmp, gitPath);
  vi.stubEnv("PATH", `${join(root, "bin")}:${process.env["PATH"] ?? ""}`);
  const count = (word: string): number => readFileSync(log, "utf8").split("\n").filter((line) => line === word).length;

  const childrenBefore = children();
  const server = await startServer({
    herdrClient: new SlowCore([], [worker("t1", { cwd })]), sessionLocator: createRemoteAwareLocator(new SlowCore([], []), new Map()),
    logger: createNoopLogger(), servicePartsDir: join(root, "parts"),
    configOptions: { env: { PATH: process.env["PATH"], HOME: join(root, "home"), ORCA_HOME: join(root, "orca"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: join(root, "none") } },
  });
  await vi.waitFor(() => { expect(count("start")).toBeGreaterThan(0); }, { interval: 10 });
  await server.stop();
  expect(count("end"), "stop() 返回时还在跑的").toBe(count("start"));
  // 同一次识别的下一条命令紧接着上一条起：这时子进程数回到开始前，就是没有接着起的了。
  await turns();
  expect(children(), "stop() 返回以后又起的").toBe(childrenBefore);
});

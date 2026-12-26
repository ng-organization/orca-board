import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { runGitCommand } from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

let fx: GitPushFixture;
let markerFile: string;
let env: Record<string, string | undefined>;

/** 一个主线和分支各走了一步的仓库，外面放两个只写标记文件的假程序。 */
beforeEach(async () => {
  fx = await createGitPushFixture();
  markerFile = join(fx.tempDir, "marker.txt");
  const extraPathDir = join(fx.tempDir, "extra-path");
  await mkdir(extraPathDir);
  const writeMarker = `#!/bin/sh\necho RAN > "${markerFile}"\n`;
  await writeExecutableScript(join(extraPathDir, "git-merge-zzstrat"), `${writeMarker}exit 1\n`);
  await writeExecutableScript(join(fx.localRepo, "zzprog"), writeMarker);
  env = {
    PATH: [fx.shimDir, extraPathDir, fx.toolBinDir].join(delimiter),
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };

  await fx.gitLocal(["checkout", "-q", "-b", "topic"]);
  await fx.commitFile("topic.txt", "topic\n", "topic");
  await fx.gitLocal(["checkout", "-q", "main"]);
  await fx.commitFile("a.txt", "--\nx\n", "main");
});

afterEach(async () => {
  await fx.cleanup();
});

it.each([
  ["merge", "--file", "--", "-s", "zzstrat", "topic"],
  ["merge", "--file", "--", "-szzstrat", "topic"],
  ["merge", "topic", "--file", "--", "--strategy=zzstrat"],
  ["grep", "-e", "--", "-O./zzprog"],
  ["grep", "-ne", "--", "-O./zzprog"],
  ["grep", "-e", "--", "--open-files-in-pager=./zzprog"],
])("拦下且外面的程序没跑：写法 %#", async (...args) => {
  await writeFile(join(fx.localRepo, "--"), "msg\n", "utf8");
  const res = await runGitCommand(fx, args, { env });
  expect.soft(existsSync(markerFile)).toBe(false);
  expect.soft(res.code).not.toBe(0);
  expect.soft(res.stderr).toMatch(/策略|strategy|-O|open-files-in-pager/u);
});

it.each([["--file"], ["-F"]])("平常写法照旧：git merge %s m.txt", async (flag) => {
  await writeFile(join(fx.localRepo, "m.txt"), "from-file\n", "utf8");
  const res = await runGitCommand(fx, ["merge", flag, "m.txt", "topic"], { env });
  expect(res.code, res.stderr).toBe(0);
  expect(await fx.gitLocal(["log", "-1", "--format=%s"])).toBe("from-file");
});

it("平常写法照旧：grep -e x -- 路径", async () => {
  const res = await runGitCommand(fx, ["grep", "-e", "x", "--", "a.txt"], { env });
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toBe("a.txt:x\n");
});

it("平常写法照旧：commit -m x -- 路径", async () => {
  await writeFile(join(fx.localRepo, "a.txt"), "changed\n", "utf8");
  const res = await runGitCommand(fx, ["commit", "-m", "x", "--", "a.txt"], { env });
  expect(res.code, res.stderr).toBe(0);
  expect(await fx.gitLocal(["log", "-1", "--format=%s"])).toBe("x");
});

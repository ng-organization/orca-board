import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { captureReadOnlyGitText, extractGitRangeContent } from "@orca-board/leak-scan";
import { buildFakeGitHubToken, runRealGit } from "../../testing/fixtures/guard-runner.ts";
import {
  createInstalledShimFixture,
  listRefs,
  refusalProblems,
  runGitCommand,
  type InstalledShimFixture,
} from "./git-push-shim-test-fixture.ts";

let fx: InstalledShimFixture;

beforeEach(async () => {
  fx = await createInstalledShimFixture();
});

afterEach(async () => {
  await fx.installer.cleanup();
});

it("装好的替身放行干净推送，拦下分两次提交拼成的跨行 curl 鉴权头，也拦下带 NUL 的二进制文件里的密钥", async () => {
  const fakeBearer = ["mySuper", "SecretToken", "1234567890", "abcd"].join("");
  const skeleton = [
    "curl https://example.com \\",
    "  -X POST \\",
    '  -H "Accept: application/json" \\',
  ].join("\n");
  // PATH 里只有替身：真 git、node、bash 都得靠启动脚本里写死的绝对路径。
  const env = { PATH: fx.installer.binDir };
  const cleanSha = await fx.installer.commitLocal("req.sh", `${skeleton}\n`, "clean curl skeleton");
  const clean = await runGitCommand(fx, ["push", "origin", "main", "HEAD:refs/heads/copy"], { env });
  expect(clean.code, clean.stderr).toBe(0);
  for (const ref of ["refs/heads/main", "refs/heads/copy"]) {
    expect(await listRefs(fx)).toContain(`${cleanSha} commit\t${ref}`);
  }

  await fx.installer.commitLocal(
    "req.sh",
    `${skeleton}\n  -H "Authorization: Bearer ${fakeBearer}"\n`,
    "append bearer header",
  );
  const split = await runGitCommand(fx, ["push", "origin", "main"], { env });
  expect(refusalProblems(split, ["curl-auth-header"], [fakeBearer])).toEqual([]);

  const git = (args: readonly string[]): Promise<string> =>
    runRealGit(fx.realGitPath, fx.localRepo, args, fx.baseEnv);
  await git(["reset", "-q", "--hard", cleanSha]);
  const fakeToken = buildFakeGitHubToken();
  await writeFile(
    join(fx.localRepo, "fixture.bin"),
    Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(`token=${fakeToken}\n`, "utf8")]),
  );
  await git(["add", "fixture.bin"]);
  await git(["commit", "-q", "-m", "add bin"]);
  const binary = await runGitCommand(fx, ["push", "origin", "main"]);
  expect(refusalProblems(binary, ["github-pat"], [fakeToken])).toEqual([]);
});

it("装好的替身排在 PATH 首位、环境里没给真 git 路径时，扫描包自己找得到真 git，带 --git-dir 的只读调用照常", async () => {
  expect(fx.baseEnv).not.toHaveProperty("ORCA_BOARD_REAL_GIT");
  const baseSha = await fx.installer.readRemoteMain();
  const headSha = await fx.installer.commitLocal("leak-check.txt", "clean change\n", "clean range");
  const range = await extractGitRangeContent({
    gitBin: "git",
    cwd: fx.localRepo,
    env: fx.baseEnv,
    revArgs: [`${baseSha}..${headSha}`],
  });
  expect(range.ok, range.ok ? "" : range.message).toBe(true);
  const head = await captureReadOnlyGitText(
    "git",
    ["--git-dir", join(fx.localRepo, ".git"), "rev-parse", "HEAD"],
    fx.installer.tempDir,
    fx.baseEnv,
  );
  expect(head.stdout.trim(), head.stderr).toBe(headSha);
});

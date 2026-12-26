import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { extractGitRangeContent } from "../index.ts";
import {
  createFakeGitWrapper,
  createSimpleRepoFixture,
  type FakeGitMode,
  type SimpleRepoFixture,
} from "./git-range-extract.batch-test-fixture.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function useSimpleRepo(): SimpleRepoFixture {
  const fx = createSimpleRepoFixture();
  cleanups.push(fx.cleanup);
  return fx;
}

it.each<FakeGitMode>([
  "diff_tree_drop_one",
  "diff_tree_exit_error",
  "diff_tree_garbage_after_commit",
])("diff-tree --stdin 少一个提交、非零退出、中间夹着不认得的行（%s）：整次失败，不当成空提交放行", async (mode) => {
  const fx = useSimpleRepo();
  const wrapper = createFakeGitWrapper(fx.tempDir, fx.realGitBin, fx.env, mode);
  const res = await extractGitRangeContent({
    gitBin: wrapper.gitBin,
    cwd: fx.repoDir,
    env: wrapper.env,
    revArgs: [fx.shas[2]],
  });
  expect(readFileSync(wrapper.logFile, "utf8")).toMatch(/diff-tree.*--stdin/u);
  expect(res.ok ? res.commits.map((c) => c.changedFiles.length) : res.code).toBe("git_error");
});

it("开了 log.showSignature 又有带签名的提交：照常读完，不因为多出来的验签文字报错", async () => {
  const fx = useSimpleRepo();
  const git = (args: readonly string[], input?: string): string =>
    execFileSync(fx.realGitBin, args, { cwd: fx.repoDir, env: fx.env, encoding: "utf8", input }).trim();
  git(["config", "log.showSignature", "true"]);
  const gpg = join(fx.tempDir, "gpg");
  writeFileSync(gpg, "#!/bin/sh\necho 'gpg: Good signature' >&2\n", { mode: 0o755 });
  git(["config", "gpg.program", gpg]);
  const signed = git(
    ["hash-object", "-t", "commit", "-w", "--stdin"],
    [
      `tree ${git(["rev-parse", `${fx.shas[2]}^{tree}`])}`,
      `parent ${fx.shas[2]}`,
      "author Test User <test@example.invalid> 1700000004 +0000",
      "committer Test User <test@example.invalid> 1700000004 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " AAAA",
      " -----END PGP SIGNATURE-----",
      "",
      "signed commit",
      "",
    ].join("\n"),
  );
  const res = await extractGitRangeContent({
    gitBin: fx.realGitBin,
    cwd: fx.repoDir,
    env: fx.env,
    revArgs: [signed],
  });
  expect(res.ok ? res.commits.map((c) => c.sha) : res.message).toEqual([...fx.shas, signed]);
});

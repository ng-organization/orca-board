/**
 * 没带 -R、没设 GH_REPO 时，用真 git 读当前目录的远端，核对是不是绑定仓库。
 * 网址写法和命令种类的枚举在 packages/outbound-args 的单测里，这里只放要真 git 才测得到的。
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkGhInvocation, createDefaultDeps } from "../../check-outbound-github.ts";
import { writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  BOUND_REPO,
  OTHER_REPO,
  createOutboundGhTargetFixture,
  httpsUrl,
  remoteConfig,
  rewriteConfig,
  type EnvOverrides,
  type OutboundGhTargetFixture,
} from "./outbound-gh-target-test-fixture.ts";
import { allowedWith, deniedWith } from "./outbound-gh-decision-test-fixture.ts";

const NEW = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";
const SAME_OWNER = "fake-old-org/other-repo";
const NEW_WITH_ALIAS: EnvOverrides = { ORCA_BOARD_BOUND_REPO: NEW, ORCA_BOARD_BOUND_REPO_ALIASES: OLD };
const OLD_WITH_ALIAS: EnvOverrides = { ORCA_BOARD_BOUND_REPO: OLD, ORCA_BOARD_BOUND_REPO_ALIASES: NEW };

const BASE = "gh-resolved = base";
const PARTIAL_CLONE = "partialclonefilter = blob:none";
const origin = (repo: string, ...extra: readonly string[]): string => remoteConfig("origin", httpsUrl(repo), ...extra);
const upstream = (repo: string, ...extra: readonly string[]): string => remoteConfig("upstream", httpsUrl(repo), ...extra);

let fx: OutboundGhTargetFixture;

beforeAll(async () => {
  fx = await createOutboundGhTargetFixture();
});

afterAll(async () => {
  await fx.cleanup();
});

function check(cwd: string, env: EnvOverrides = {}): ReturnType<typeof checkGhInvocation> {
  return checkGhInvocation(
    ["run", "rerun", "1"],
    createDefaultDeps({ env: { ...fx.env, ...env }, homeDir: fx.fakeHomeDir, cwd, stdinIsTTY: true }),
  );
}

const mismatch = (actualRepo: string): unknown =>
  deniedWith([`当前目录的 git 远端（github.com/${actualRepo}）`, "绑定仓库", "不一致"]);
const cannotVerify = (detail: string): unknown => deniedWith(["无法核对当前目录的 git 远端", detail]);

type BlockedRow = readonly [title: string, gitConfig: string, actualRepo: string, env?: EnvOverrides];

const BLOCKED_ROWS: readonly BlockedRow[] = [
  ["远端是别的仓库", origin(OTHER_REPO), OTHER_REPO],
  ["多个远端、没设 gh-resolved，有一个是别的仓库", origin(BOUND_REPO) + upstream(OTHER_REPO), OTHER_REPO],
  ["gh-resolved=base 锁到别的仓库", origin(BOUND_REPO) + upstream(OTHER_REPO, BASE), OTHER_REPO],
  ["insteadOf 把绑定仓库换成别的仓库", origin(BOUND_REPO) + rewriteConfig("insteadOf", BOUND_REPO, OTHER_REPO), OTHER_REPO],
  ["insteadOf 换仓、同时 gh-resolved=base", origin(BOUND_REPO, BASE) + rewriteConfig("insteadOf", BOUND_REPO, OTHER_REPO), OTHER_REPO],
  ["pushInsteadOf 只改推送地址", origin(BOUND_REPO) + rewriteConfig("pushInsteadOf", BOUND_REPO, OTHER_REPO), OTHER_REPO],
  ["部分克隆，取的地址是别的仓库、推的是绑定仓库", origin(OTHER_REPO, `pushurl = ${httpsUrl(BOUND_REPO)}`, PARTIAL_CLONE), OTHER_REPO],
  ["部分克隆，取的地址是绑定仓库、推的是别的仓库", origin(BOUND_REPO, `pushurl = ${httpsUrl(OTHER_REPO)}`, PARTIAL_CLONE), OTHER_REPO],
  ["配了曾用地址，远端是同 owner 的另一个仓库", origin(SAME_OWNER), SAME_OWNER, NEW_WITH_ALIAS],
  ["配了曾用地址，insteadOf 把它换成同 owner 的另一个仓库", origin(OLD) + rewriteConfig("insteadOf", OLD, SAME_OWNER), SAME_OWNER, NEW_WITH_ALIAS],
  ["没指定真 git、PATH 里有，远端是别的仓库", origin(OTHER_REPO), OTHER_REPO, { ORCA_BOARD_REAL_GIT: undefined }],
];

for (const [title, gitConfig, actualRepo, env] of BLOCKED_ROWS) {
  it(`拦下并点出实际仓库：${title}`, async () => {
    expect(await check(await fx.makeDir(gitConfig), env)).toEqual(mismatch(actualRepo));
  });
}

const ALLOWED_ROWS: ReadonlyArray<readonly [title: string, gitConfig: string | null, env?: EnvOverrides]> = [
  ["远端是绑定仓库", origin(BOUND_REPO)],
  ["gh-resolved=base 锁到绑定仓库，另一个远端是别的仓库", origin(BOUND_REPO, BASE) + upstream(OTHER_REPO)],
  ["insteadOf 把别的远端换成绑定仓库", origin(OTHER_REPO) + rewriteConfig("insteadOf", OTHER_REPO, BOUND_REPO)],
  ["部分克隆，两个地址都是绑定仓库", origin(BOUND_REPO, PARTIAL_CLONE)],
  ["远端是曾用地址", origin(OLD), NEW_WITH_ALIAS],
  ["绑定和别名对调，远端是新地址", origin(NEW), OLD_WITH_ALIAS],
  ["过渡期新旧地址两个远端", origin(NEW) + upstream(OLD), NEW_WITH_ALIAS],
  ["gh-resolved=base 锁到曾用地址", origin(OTHER_REPO) + upstream(OLD, BASE), NEW_WITH_ALIAS],
  ["没设绑定仓库，远端是别的仓库", origin(OTHER_REPO), { ORCA_BOARD_BOUND_REPO: undefined }],
  ["没有任何远端的仓库", ""],
  ["非 git 目录", null],
  ["非 git 目录、也找不到真 git", null, { ORCA_BOARD_REAL_GIT: undefined, PATH: "" }],
];

for (const [title, gitConfig, env] of ALLOWED_ROWS) {
  it(`放行：${title}`, async () => {
    expect(await check(await fx.makeDir(gitConfig), env)).toEqual(allowedWith());
  });
}

it("GIT_DIR 指向别的仓库时按它核对：人在非 git 目录、人在绑定仓库里都拦下", async () => {
  const env = { GIT_DIR: join(await fx.makeDir(origin(OTHER_REPO)), ".git") };
  expect(await check(await fx.makeDir(null), env)).toEqual(mismatch(OTHER_REPO));
  expect(await check(await fx.makeDir(origin(BOUND_REPO)), env)).toEqual(mismatch(OTHER_REPO));
});

it("设了 GIT_DIR、GIT_WORK_TREE、GIT_COMMON_DIR 但 git 认不出仓库时，不当成普通目录放行", async () => {
  const plainDir = await fx.makeDir(null);
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) {
    expect(await check(plainDir, { [name]: join(plainDir, "no-such-dir") })).toEqual(cannotVerify("not a git repository"));
  }
});

it("指定的真 git 不存在、不可执行或其实是替身时不放行", async () => {
  const repo = await fx.makeDir(origin(BOUND_REPO));
  const forward = `exec "${fx.realGitPath}" "$@"\n`;
  const notExecutable = join(repo, "git-not-executable");
  await writeFile(notExecutable, `#!/usr/bin/env bash\n${forward}`, "utf8");
  await chmod(notExecutable, 0o644);
  const shim = join(repo, "git-shim");
  await writeExecutableScript(shim, `#!/usr/bin/env bash\n# check-git-push.ts 启动脚本\n${forward}`);

  for (const realGit of [join(repo, "no-such-git"), notExecutable, shim]) {
    expect(await check(repo, { ORCA_BOARD_REAL_GIT: realGit })).toEqual(cannotVerify("ORCA_BOARD_REAL_GIT"));
  }
});

it("没指定真 git、PATH 里也找不到：人在仓库里（含子目录）或设了 GIT_DIR 时不放行", async () => {
  const noGit = { ORCA_BOARD_REAL_GIT: undefined, PATH: fx.toolBinDir };
  const repo = await fx.makeDir(origin(OTHER_REPO));
  const subDir = join(repo, "a", "b");
  await mkdir(subDir, { recursive: true });
  expect(await check(repo, noGit)).toEqual(cannotVerify("找不到可用的真 git"));
  expect(await check(subDir, noGit)).toEqual(cannotVerify("找不到可用的真 git"));
  expect(await check(await fx.makeDir(null), { ...noGit, GIT_DIR: join(repo, ".git") })).toEqual(cannotVerify("找不到可用的真 git"));
});

it("git 自己报错时不放行：仓库配置写坏、读远端失败、读 gh-resolved 失败", async () => {
  expect(await check(await fx.makeDir("[remote \"origin\n"))).toEqual(cannotVerify("bad config"));

  const repo = await fx.makeDir(origin(BOUND_REPO));
  for (const failing of ["remote", "config"]) {
    const brokenGit = join(repo, `git-broken-${failing}`);
    await writeExecutableScript(
      brokenGit,
      `#!/usr/bin/env bash\nif [ "$1" = ${failing} ]; then echo "simulated ${failing} failure" >&2; exit 3; fi\nexec "${fx.realGitPath}" "$@"\n`,
    );
    expect(await check(repo, { ORCA_BOARD_REAL_GIT: brokenGit })).toEqual(cannotVerify(`simulated ${failing} failure`));
  }
});

// #1875 验收打回：带「只许推本机」记号时，按仓库设置、套着推这几种情形也照样判。
// 「外面」一律用不带 ./ 的裸名字代替：替身按认不出来拒，真 git 却当成本机相对路径，漏过去也只写进临时目录，不连网。
import { writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitTestFile, runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  createInstalledShimFixture,
  listRefs,
  refusalProblems,
  runGitCommand,
  type InstalledShimFixture,
} from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const LOCAL_ONLY = { ORCA_BOARD_PUSH_LOCAL_ONLY: "1", GIT_TERMINAL_PROMPT: "0" } as const;
const OUTSIDE = "outside.git";
const REFSPEC = "HEAD:refs/heads/feat/local-only";
const REFUSED = ["已拦下 git push", "本机"] as const;

type Target = Pick<GitPushFixture, "realGitPath" | "localRepo" | "baseEnv">;

async function createBare(fx: Target, path: string): Promise<string> {
  await runRealGit(fx.realGitPath, fx.localRepo, ["init", "--bare", "-q", "-b", "main", path], fx.baseEnv);
  return path;
}

describe("仓库设置", () => {
  let fx: GitPushFixture;

  afterEach(async () => {
    await fx.cleanup();
  });

  it("远端设置指定了自己的接收程序：看不出最后写到哪，拒", async () => {
    fx = await createGitPushFixture();
    const outside = await createBare(fx, join(fx.localRepo, OUTSIDE));
    const program = join(fx.tempDir, "receive.sh");
    await writeExecutableScript(program, `#!/usr/bin/env bash\nexec "${fx.realGitPath}" receive-pack "${outside}"\n`);
    await fx.gitLocal(["config", "remote.origin.receivepack", program]);

    const res = await runGitCommand(fx, ["push", "origin", REFSPEC], { env: LOCAL_ONLY });

    expect(refusalProblems(res, REFUSED)).toEqual([]);
    expect(await listRefs(fx, outside)).toBe("");
  });

  it.each([
    ["push.recurseSubmodules", "on-demand"],
    ["submodule.recurse", "true"],
  ])("设置 %s=%s 会带着子模块一起推，子模块有一个地址在外面：一条都不推", async (key, value) => {
    fx = await createGitPushFixture();
    const seed = await createBare(fx, join(fx.tempDir, "sub-seed.git"));
    await fx.gitLocal(["push", "-q", seed, "HEAD:refs/heads/main"]);
    // git submodule 是脚本，要用到隔离工具目录里没有的系统命令。
    await runRealGit(
      fx.realGitPath,
      fx.localRepo,
      ["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", seed, "sub"],
      { ...fx.baseEnv, PATH: [fx.baseEnv["PATH"], "/usr/bin", "/bin"].join(delimiter) },
    );
    const subRepo = join(fx.localRepo, "sub");
    const inSub = (args: readonly string[]): Promise<string> =>
      runRealGit(fx.realGitPath, subRepo, args, fx.baseEnv);
    const commitSub = { realGitPath: fx.realGitPath, repoDir: subRepo, env: fx.baseEnv };
    await commitTestFile({ ...commitSub, fileName: "sub.txt", content: "子模块的改动\n", message: "sub change" });
    const localBare = await createBare(fx, join(fx.tempDir, "sub-local.git"));
    await inSub(["config", "remote.origin.pushurl", localBare]);
    await inSub(["config", "--add", "remote.origin.pushurl", OUTSIDE]);
    await fx.gitLocal(["add", "sub"]);
    await fx.commitFile("bump.txt", "更新子模块\n", "bump sub");
    await fx.gitLocal(["config", key, value]);

    const res = await runGitCommand(fx, ["push", "origin", "HEAD:refs/heads/main"], { env: LOCAL_ONLY });

    expect(refusalProblems(res, REFUSED)).toEqual([]);
    expect(await listRefs(fx, localBare), "子模块的本机远端先被写进去了").toBe("");
  });

  /** 真 git 一收到 push 就先跑 `before`；用来看替身有没有在起真推送之前就拦下。 */
  async function gitThatOnPush(before: string): Promise<string> {
    const path = join(fx.tempDir, "git-on-push");
    await writeExecutableScript(
      path,
      `#!/usr/bin/env bash\ncase " $* " in *" push "*) ${before} ;; esac\nexec "${fx.realGitPath}" "$@"\n`,
    );
    return path;
  }

  const rule = (base: string, prefix: string, key = "insteadOf"): string => `[url "${base}"]\n\t${key} = ${prefix}\n`;

  it.each<{ readonly name: string; readonly rules: (path: string) => string; readonly target?: string }>([
    { name: "推送改写规则", rules: (path) => rule(OUTSIDE, path, "pushInsteadOf") },
    { name: "空前缀", rules: () => rule(OUTSIDE, "") },
    { name: "换成空地址", rules: () => rule("", "/prefix/"), target: `/prefix/${OUTSIDE}` },
    {
      name: "同一个前缀有两条规则",
      rules: (path) => [rule(OUTSIDE, "unused"), rule("/tmp", path), rule(OUTSIDE, path)].join(""),
    },
  ])("直接写地址、$name：跟真 git 改写得一样，起真推送之前就拒", async ({ rules, target }) => {
    fx = await createGitPushFixture();
    const included = join(fx.tempDir, "rules.inc");
    await writeFile(included, rules(fx.remoteRepo), "utf8");
    await fx.gitLocal(["config", "include.path", included]);

    const res = await runGitCommand(fx, ["push", target ?? fx.remoteRepo, REFSPEC], {
      env: { ...LOCAL_ONLY, ORCA_BOARD_REAL_GIT: await gitThatOnPush("echo STARTED_REAL_PUSH; exit 0") },
    });

    expect(res.stdout).not.toContain("STARTED_REAL_PUSH");
    expect(refusalProblems(res, REFUSED)).toEqual([]);
  });

  it("还没有提交的分支、不写远端：按这条分支自己的设置找默认远端，有一个在外面就一条都不推", async () => {
    fx = await createGitPushFixture();
    const localBare = await createBare(fx, join(fx.tempDir, "second.git"));
    await fx.gitLocal(["tag", "v1"]);
    await fx.gitLocal(["checkout", "-q", "--orphan", "unborn"]);
    await fx.gitLocal(["config", "remote.out.pushurl", localBare]);
    await fx.gitLocal(["config", "--add", "remote.out.pushurl", OUTSIDE]);
    await fx.gitLocal(["config", "branch.unborn.pushRemote", "out"]);
    await writeFile(join(fx.localRepo, "HEAD"), "跟 HEAD 同名的文件\n", "utf8");

    const res = await runGitCommand(fx, ["push", "--tags"], { env: LOCAL_ONLY });

    expect(refusalProblems(res, REFUSED)).toEqual([]);
    expect(await listRefs(fx, localBare)).toBe("");
  });

  it("起真推送之后地址才变到外面：推送前的钩子再核一次，拒", async () => {
    fx = await createGitPushFixture();
    const outside = await createBare(fx, join(fx.localRepo, OUTSIDE));
    const changeUrl = `"${fx.realGitPath}" config remote.origin.url ${OUTSIDE}`;

    const res = await runGitCommand(fx, ["push", "origin", REFSPEC], {
      env: { ...LOCAL_ONLY, ORCA_BOARD_REAL_GIT: await gitThatOnPush(changeUrl) },
    });

    expect(refusalProblems(res, REFUSED)).toEqual([]);
    expect(await listRefs(fx, outside)).toBe("");
  });

  it("记号取值认不出、子模块写在命令上、外部传输程序、网络共享路径：都拒；file:// 的本机路径照常", async () => {
    fx = await createGitPushFixture();
    const push = (args: readonly string[], marker = "1"): ReturnType<typeof runGitCommand> =>
      runGitCommand(fx, ["push", ...args, REFSPEC], { env: { ...LOCAL_ONLY, ORCA_BOARD_PUSH_LOCAL_ONLY: marker } });

    for (const marker of ["0", "true"]) {
      expect(refusalProblems(await push(["origin"], marker), REFUSED), `取值 ${marker}`).toEqual([]);
    }
    for (const args of [["--recurse-submodules=on-demand", "origin"], ["--recurse-submodules=only", "origin"], ["//server.invalid/share"]]) {
      expect(refusalProblems(await push(args), REFUSED), args.join(" ")).toEqual([]);
    }
    const viaFile = await push([`file://localhost${fx.remoteRepo}`]);
    expect(viaFile.code, viaFile.stderr).toBe(0);
    await fx.gitLocal(["config", "remote.origin.vcs", "unknown"]);
    expect(refusalProblems(await push(["origin"]), REFUSED), "外部传输程序").toEqual([]);
  });
});

describe("套着推：记号跟着走", () => {
  let fx: InstalledShimFixture;

  afterEach(async () => {
    await fx.installer.cleanup();
  });

  const gitLocal = (args: readonly string[]): Promise<string> =>
    runRealGit(fx.realGitPath, fx.localRepo, args, fx.baseEnv);

  async function prepare(): Promise<string> {
    fx = await createInstalledShimFixture();
    await gitLocal(["remote", "add", "out", OUTSIDE]);
    return createBare(fx, join(fx.localRepo, OUTSIDE));
  }

  it.each([
    ["post-checkout", ["checkout", "-q", "-B", "feat/nested"]],
    ["pre-push", ["push", "origin", "HEAD:refs/heads/outer"]],
  ])("仓库的 %s 钩子里再经替身推到外面，也拒", async (hook, args) => {
    const outside = await prepare();
    await writeExecutableScript(
      join(fx.localRepo, ".git", "hooks", hook),
      `#!/usr/bin/env bash\n[ "\${1:-}" = out ] && exit 0\nexec "${fx.shimGit}" push out ${REFSPEC}\n`,
    );

    const marked = await runGitCommand(fx, args, { env: LOCAL_ONLY });
    expect(await listRefs(fx, outside)).toBe("");
    expect(marked.stderr).toContain("已拦下 git push");

    await runGitCommand(fx, args);
    expect(await listRefs(fx, outside), "没带记号的照常推得上去").not.toBe("");
  });

  it("经 gh 替身起的真 gh 自己去推，记号也在", async () => {
    const outside = await prepare();
    await writeExecutableScript(
      fx.installer.realGhPath,
      `#!/usr/bin/env bash\nexec "${fx.shimGit}" push out ${REFSPEC}\n`,
    );
    const viaGh = (env: Readonly<Record<string, string>>): ReturnType<typeof runGitCommand> =>
      runGitCommand(fx, ["pr", "list"], { bin: fx.ghShim, env });

    const marked = await viaGh(LOCAL_ONLY);
    expect(await listRefs(fx, outside)).toBe("");
    expect(marked.stderr).toContain("已拦下 git push");

    await viaGh({});
    expect(await listRefs(fx, outside), "没带记号的照常推得上去").not.toBe("");
  });
});

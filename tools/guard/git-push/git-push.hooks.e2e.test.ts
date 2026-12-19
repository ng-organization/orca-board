import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildFakeGitHubToken,
  buildFakeStripeKey,
  createIsolatedToolBin,
  createWarningGitDir,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  GIT_PUSH_SHIM_SCRIPT,
  createGitPushFixture,
  type GitPushFixture,
} from "./git-push-test-fixture.ts";

let fx: GitPushFixture;

beforeEach(async () => {
  fx = await createGitPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it(
  "仓库自带的 .git/hooks/pre-push 与局部 core.hooksPath 钩子照样会跑且按其退出码生效",
  async () => {
    const defaultHookMarker = join(fx.tempDir, "default-hook.log");
    await writeExecutableScript(
      join(fx.localRepo, ".git", "hooks", "pre-push"),
      [
        "#!/usr/bin/env bash",
        `printf 'ARGS:%s|PARAMS:%s\\n' "$*" "\${GIT_CONFIG_PARAMETERS:-}" > "${defaultHookMarker}"`,
        `cat >> "${defaultHookMarker}"`,
        "",
      ].join("\n"),
    );

    const shaA = await fx.commitFile("hook-a.txt", "干净 A\n", "hook a");
    const resA = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(resA.code, resA.stderr).toBe(0);
    const markerA = await readFile(defaultHookMarker, "utf8");
    expect(markerA).toContain(`ARGS:origin ${fx.remoteRepo}`);
    expect(markerA).toContain(shaA);
    expect(markerA).not.toContain("git-push-hooks");

    const customHooksDir = join(fx.localRepo, ".my-hooks");
    await mkdir(customHooksDir);
    const customHookMarker = join(fx.tempDir, "custom-hook.log");
    const customHookPath = join(customHooksDir, "pre-push");
    await writeExecutableScript(
      customHookPath,
      `#!/usr/bin/env bash\nprintf 'CUSTOM_RAN:%s\\n' "$1" > "${customHookMarker}"\ncat >/dev/null\n`,
    );
    await fx.gitLocal(["config", "core.hooksPath", ".my-hooks"]);

    const subDir = join(fx.localRepo, "nested");
    await mkdir(subDir);
    const shaB = await fx.commitFile("hook-b.txt", "干净 B\n", "hook b");
    const resB = await spawnCommand({
      bin: fx.shimGit,
      args: ["-C", subDir, "push", "origin", "main"],
      cwd: fx.tempDir,
      env: fx.baseEnv,
    });
    expect(resB.code, resB.stderr).toBe(0);
    expect((await readFile(customHookMarker, "utf8")).trim()).toBe("CUSTOM_RAN:origin");
    expect(await fx.remoteRef()).toBe(shaB);

    await writeExecutableScript(
      customHookPath,
      "#!/usr/bin/env bash\necho 'REPO_HOOK_REJECTED' >&2\nexit 3\n",
    );
    await fx.commitFile("hook-c.txt", "干净 C\n", "hook c");
    const resC = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(resC.code).not.toBe(0);
    expect(resC.stderr).toContain("REPO_HOOK_REJECTED");
    expect(await fx.remoteRef()).toBe(shaB);
  },
);

it(
  "同一行带 gitleaks:allow 的假密钥与假私人词照样被拦（#37）",
  async () => {
    const remoteBefore = await fx.remoteRef();
    const fakeToken = buildFakeGitHubToken();
    await fx.commitFile("allow-secret.txt", `token=${fakeToken} # gitleaks:allow\n`, "allow");

    const blockedSecret = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(blockedSecret.code).not.toBe(0);
    expect(blockedSecret.stderr).toContain("github-pat");
    expect(blockedSecret.stderr).not.toContain(fakeToken);
    expect(await fx.remoteRef()).toBe(remoteBefore);

    await fx.gitLocal(["reset", "--hard", remoteBefore]);
    await fx.commitFile("allow-priv.txt", "主机 fake-host-alpha-88 # gitleaks:allow\n", "allow priv");
    const blockedPriv = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(blockedPriv.code).not.toBe(0);
    expect(blockedPriv.stderr).toContain("fake-private-host");
    expect(blockedPriv.stderr).not.toContain("fake-host-alpha-88");
    expect(await fx.remoteRef()).toBe(remoteBefore);
  },
);

it(
  "仓库含 .gitleaksignore 不能绕过（#41）",
  async () => {
    const remoteBefore = await fx.remoteRef();
    const fakeToken = buildFakeGitHubToken();
    const shaSecret = await fx.commitFile("s.txt", `token=${fakeToken}\n`, "secret commit");
    await writeFile(join(fx.localRepo, ".gitleaksignore"), `${shaSecret}:s.txt:github-pat:1\n`, "utf8");

    const blockedIgnore = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(blockedIgnore.code).not.toBe(0);
    expect(blockedIgnore.stderr).toContain("github-pat");
    expect(await fx.remoteRef()).toBe(remoteBefore);
  },
);

it(
  "git 往 stderr 写警告不能绕过（#41）",
  async () => {
    const remoteBefore = await fx.remoteRef();
    const fakeToken = buildFakeGitHubToken();
    await fx.commitFile("s.txt", `token=${fakeToken}\n`, "secret commit");
    const warnGitDir = join(fx.tempDir, "warn-git-bin");
    const warnGitBin = await createWarningGitDir(
      warnGitDir,
      fx.realGitPath,
      "warning: simulated git stderr warning",
    );

    const blockedWarn = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: {
        ...fx.baseEnv,
        PATH: [fx.shimDir, warnGitDir, fx.toolBinDir].join(delimiter),
        ORCA_BOARD_REAL_GIT: warnGitBin,
      },
    });
    expect(blockedWarn.code).not.toBe(0);
    expect(blockedWarn.stderr).toContain("github-pat");
    expect(await fx.remoteRef()).toBe(remoteBefore);
  },
);

it(
  "密钥紧跟标点不能绕过（#41）",
  async () => {
    const remoteBefore = await fx.remoteRef();
    const fakeStripe = buildFakeStripeKey();
    await fx.commitFile("punct.md", `请检查 (${fakeStripe}).\n`, "trailing punct");

    const blockedPunct = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(blockedPunct.code).not.toBe(0);
    expect(blockedPunct.stderr).not.toContain(fakeStripe);
    expect(await fx.remoteRef()).toBe(remoteBefore);
  },
);

it(
  "提交说明含密钥不能绕过（#41）",
  async () => {
    const remoteBefore = await fx.remoteRef();
    const fakeStripe = buildFakeStripeKey();
    await fx.commitFile("clean-body.txt", "文件本身干净\n", `提交说明误带 ${fakeStripe}.`);

    const blockedMsg = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: fx.baseEnv,
    });
    expect(blockedMsg.code).not.toBe(0);
    expect(blockedMsg.stderr).not.toContain(fakeStripe);
    expect(await fx.remoteRef()).toBe(remoteBefore);
  },
);

it(
  "本机 PATH 里已有 git 替身时，测试隔离环境结果不变且不会调到本机替身（#40）",
  async () => {
    const hostShimDir = join(fx.tempDir, "host-shim-bin");
    const hostShimCalled = join(fx.tempDir, "host-shim-called.log");
    await mkdir(hostShimDir);
    await writeExecutableScript(
      join(hostShimDir, "git"),
      `#!/usr/bin/env bash\n# ${GIT_PUSH_SHIM_SCRIPT}\necho "HOST_SHIM_CALLED" > "${hostShimCalled}"\nexit 127\n`,
    );

    const isolated = await createIsolatedToolBin({
      dir: join(fx.tempDir, "isolated-from-polluted-host"),
      hostEnv: { PATH: [hostShimDir, process.env["PATH"] ?? ""].join(delimiter) },
      includeGit: true,
      includeGitleaks: true,
    });
    expect(isolated.realGitPath).toBe(fx.realGitPath);

    const isolatedEnv: Record<string, string | undefined> = {
      ...fx.baseEnv,
      PATH: [fx.shimDir, isolated.binDir].join(delimiter),
    };
    expect(isolatedEnv["PATH"]).not.toContain(hostShimDir);

    const revRes = await spawnCommand({
      bin: fx.shimGit,
      args: ["rev-parse", "--is-inside-work-tree"],
      cwd: fx.localRepo,
      env: isolatedEnv,
    });
    expect(revRes.code).toBe(0);
    expect(revRes.stdout.trim()).toBe("true");

    const cleanSha = await fx.commitFile("polluted-host-ok.txt", "干净\n", "ok");
    const pushRes = await spawnCommand({
      bin: fx.shimGit,
      args: ["push", "origin", "main"],
      cwd: fx.localRepo,
      env: isolatedEnv,
    });
    expect(pushRes.code, pushRes.stderr).toBe(0);
    expect(await fx.remoteRef("refs/heads/main", isolatedEnv)).toBe(cleanSha);
    await expect(access(hostShimCalled)).rejects.toThrow();
  },
);

// #1664 验收预写：盘点认得出 tools/install-shims.ts 安装的自家 git、gh 替身，不列；
// 只抄文件头或替身被改过一个字都照列；重装升级后不用改配置照样认得；别的脚本照旧；替身防泄露检查不少。
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import {
  createFakeMainCheckout,
  createInstallerFixture,
  type InstallerFixture,
} from "../../guard/install-shims/install-shims-test-fixture.ts";
import {
  createPushRepo,
  createShimAccount,
  installObservedGh,
  pushMain,
  runInstallerCli,
  writePrivateConfig,
  type ShimAccount,
} from "../../guard/install-shims/installed-shims-test-fixture.ts";
import {
  day,
  linesAbout,
  markedScript,
  runAudit,
  script,
  type AuditResult,
} from "./script-audit.acceptance-test-fixture.ts";

const CLOSED = { kind: "closed", title: "已关闭的单" } as const;

let fx: InstallerFixture;
let account: ShimAccount;
let observedGh: Awaited<ReturnType<typeof installObservedGh>>;
let checkout: string;
let binDir: string;
let gitShim: string;
let ghShim: string;
let releaseDir: string;
let gitHeader: readonly string[];
let ghHeader: readonly string[];
let shimRunEnv: Readonly<Record<string, string>>;

function flipFirstHexChar(hex: string): string {
  const first = hex[0] ?? "0";
  return `${first === "0" ? "1" : "0"}${hex.slice(1)}`;
}

async function createStateEnv(base: ShimAccount): Promise<Readonly<Record<string, string>>> {
  const stateHome = await mkdtemp(join(base.root, "state-"));
  return { ...base.env, XDG_STATE_HOME: stateHome };
}

async function writeConfig(target: ShimAccount, directories: readonly string[]): Promise<void> {
  const configFile = join(target.xdgConfig, "orca-board", "script-audit.toml");
  await mkdir(dirname(configFile), { recursive: true });
  const list = directories.map((dir) => `"${dir}"`).join(", ");
  await writeFile(configFile, `directories = [${list}]\n`, "utf8");
}

async function runOnAccount(
  target: ShimAccount,
  env: Readonly<Record<string, string>>,
  options: { readonly weekly?: boolean; readonly now?: Date } = {},
): Promise<AuditResult> {
  return runAudit({
    weekly: options.weekly ?? false,
    env,
    homeDir: target.home,
    now: options.now ?? day(0),
    lookupIssue: (issueNumber) =>
      Promise.resolve(issueNumber === 12 ? CLOSED : { kind: "open", title: "未关的单" }),
  });
}

async function withTempFiles(
  files: ReadonlyArray<readonly [string, string]>,
  action: () => Promise<void>,
): Promise<void> {
  try {
    for (const [filePath, content] of files) {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content, { encoding: "utf8", mode: 0o755 });
    }
    await action();
  } finally {
    for (const [filePath] of files) {
      await rm(filePath, { force: true });
    }
  }
}

async function withTamperedLauncher(
  filePath: string,
  mutate: (content: string) => string,
  action: () => Promise<void>,
): Promise<void> {
  const original = await readFile(filePath, "utf8");
  const mutated = mutate(original);
  if (mutated === original) {
    throw new Error(`构造篡改内容失败：${filePath} 未发生变化`);
  }
  await writeFile(filePath, mutated, { encoding: "utf8", mode: 0o755 });
  try {
    await action();
  } finally {
    await writeFile(filePath, original, { encoding: "utf8", mode: 0o755 });
  }
}

async function withTamperedSnapshotFile(
  dir: string,
  fileName: string,
  action: () => Promise<void>,
): Promise<void> {
  const target = join(dir, fileName);
  const original = await readFile(target, "utf8");
  await chmod(dir, 0o700);
  await chmod(target, 0o600);
  try {
    await writeFile(target, `${original} `, "utf8");
    await chmod(target, 0o444);
    await chmod(dir, 0o555);
    await action();
  } finally {
    await chmod(dir, 0o700);
    await chmod(target, 0o600);
    await writeFile(target, original, "utf8");
    await chmod(target, 0o444);
    await chmod(dir, 0o555);
  }
}

function readShimMeta(content: string): { readonly version: string; readonly digest: string } {
  const version = /ORCA_BOARD_SHIM_VERSION='([^']+)'/u.exec(content)?.[1];
  const digest = /ORCA_BOARD_SHIM_DIGEST='([0-9a-f]{64})'/u.exec(content)?.[1];
  if (version === undefined || digest === undefined) {
    throw new Error("生成的替身缺少版本或快照 SHA-256");
  }
  return { version, digest };
}

beforeAll(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
  observedGh = await installObservedGh(fx);
  await writePrivateConfig(join(account.xdgConfig, "orca-board", "gitleaks-private.toml"));
  checkout = join(fx.tempDir, "fake-main-checkout");
  await createFakeMainCheckout(checkout);
  const installed = await runInstallerCli(fx, account, ["--source-root", checkout]);
  if (installed.code !== 0) {
    throw new Error(`安装临时替身失败：${installed.stderr}`);
  }
  binDir = join(account.home, ".local", "bin");
  gitShim = join(binDir, "git");
  ghShim = join(binDir, "gh");
  releaseDir = await realpath(join(account.xdgData, "orca-board-shims", "current"));
  gitHeader = (await readFile(gitShim, "utf8")).split("\n").slice(0, 3);
  ghHeader = (await readFile(ghShim, "utf8")).split("\n").slice(0, 3);
  await writeConfig(account, ["~/.local/bin"]);

  const emptyHome = join(fx.tempDir, "empty-home");
  await mkdir(emptyHome);
  const pinned = [
    "SHIM_VERSION",
    "SHIM_DIGEST",
    "GIT_SHIM",
    "GH_SHIM",
    "REAL_GIT",
    "REAL_GH",
    "NODE_BIN",
    "GITLEAKS_BIN",
    "PRIVATE_GITLEAKS",
  ];
  shimRunEnv = {
    PATH: binDir,
    HOME: emptyHome,
    ...Object.fromEntries(pinned.map((name) => [`ORCA_BOARD_${name}`, "/caller-given/missing"])),
  };
});

afterAll(async () => {
  await fx.cleanup();
});

describe("#1664 盘点认得出自家装的 git、gh 替身", () => {
  it("装好替身再盘点（手动和 --weekly），git、gh 不列", async () => {
    const env = await createStateEnv(account);
    const manual = await runOnAccount(account, env);
    expect(manual.exitCode).toBe(0);
    expect(linesAbout(manual.output, ".local/bin/git")).toEqual([]);
    expect(linesAbout(manual.output, ".local/bin/gh")).toEqual([]);

    const weekly = await runOnAccount(account, env, { weekly: true });
    expect(weekly.exitCode).toBe(0);
    expect(weekly.output).toContain("要处理 0 个");
  });

  it("只抄了文件头那句话、内容不是安装脚本生成的，照列（埋错：只看文件头不核内容）", async () => {
    const env = await createStateEnv(account);
    const files: ReadonlyArray<readonly [string, string]> = [
      [join(binDir, "copied-header.sh"), `${gitHeader.slice(0, 2).join("\n")}\necho not a shim\n`],
      [join(binDir, "copied-header-desc.sh"), `${gitHeader.join("\n")}\necho not a shim\n`],
      [join(account.home, "other-bin", "git"), `${gitHeader.slice(0, 2).join("\n")}\necho fake git\n`],
      [join(account.home, "other-bin", "gh"), `${ghHeader.slice(0, 2).join("\n")}\necho fake gh\n`],
    ];
    await writeConfig(account, ["~/.local/bin", "~/other-bin"]);
    try {
      await withTempFiles(files, async () => {
        const result = await runOnAccount(account, env);
        expect(result.exitCode).toBe(0);
        expect(linesAbout(result.output, ".local/bin/copied-header.sh")).toHaveLength(1);
        expect(linesAbout(result.output, ".local/bin/copied-header-desc.sh")).toHaveLength(1);
        expect(linesAbout(result.output, "other-bin/git")).toHaveLength(1);
        expect(linesAbout(result.output, "other-bin/gh")).toHaveLength(1);
      });
    } finally {
      await writeConfig(account, ["~/.local/bin"]);
    }
  });

  it("git 替身正文被改过一个字，照列并写明「替身被改过」（埋错：只看文件头不核内容）", async () => {
    const env = await createStateEnv(account);
    await withTamperedLauncher(
      gitShim,
      (content) => content.replace("ORCA_BOARD_GIT_DEPTH:-0", "ORCA_BOARD_GIT_DEPTH:-1"),
      async () => {
        const result = await runOnAccount(account, env);
        expect(result.exitCode).toBe(0);
        expect(linesAbout(result.output, ".local/bin/git")).toEqual([
          expect.stringContaining("替身被改过"),
        ]);
        expect(linesAbout(result.output, ".local/bin/gh")).toEqual([]);
      },
    );
  });

  it("git 替身文件头里的版本被改过一个字，照列并写明「替身被改过」", async () => {
    const env = await createStateEnv(account);
    await withTamperedLauncher(
      gitShim,
      (content) => {
        const match = /(version: nogit-)([0-9a-f]{8})/u.exec(content);
        return match?.[1] === undefined || match[2] === undefined
          ? content
          : content.replace(match[0], `${match[1]}${flipFirstHexChar(match[2])}`);
      },
      async () => {
        const result = await runOnAccount(account, env);
        expect(result.exitCode).toBe(0);
        expect(linesAbout(result.output, ".local/bin/git")).toEqual([
          expect.stringContaining("替身被改过"),
        ]);
      },
    );
  });

  it("gh 替身说明文字被改过一个字，照列并写明「替身被改过」", async () => {
    const env = await createStateEnv(account);
    await withTamperedLauncher(
      ghShim,
      (content) => content.replace("SHA-256", "SHA-257"),
      async () => {
        const result = await runOnAccount(account, env);
        expect(result.exitCode).toBe(0);
        expect(linesAbout(result.output, ".local/bin/gh")).toEqual([
          expect.stringContaining("替身被改过"),
        ]);
        expect(linesAbout(result.output, ".local/bin/git")).toEqual([]);
      },
    );
  });

  it("gh 替身快照 SHA-256 被改过一个字，照列并写明「替身被改过」", async () => {
    const env = await createStateEnv(account);
    await withTamperedLauncher(
      ghShim,
      (content) => {
        const match = /(ORCA_BOARD_SHIM_DIGEST=')([0-9a-f]{64})(')/u.exec(content);
        return match?.[1] === undefined || match[2] === undefined || match[3] === undefined
          ? content
          : content.replace(match[0], `${match[1]}${flipFirstHexChar(match[2])}${match[3]}`);
      },
      async () => {
        const result = await runOnAccount(account, env);
        expect(result.exitCode).toBe(0);
        expect(linesAbout(result.output, ".local/bin/gh")).toEqual([
          expect.stringContaining("替身被改过"),
        ]);
      },
    );
  });

  it("快照目录里的文件被改过一个字，git 和 gh 都照列并写明「替身被改过」", async () => {
    const env = await createStateEnv(account);
    await withTamperedSnapshotFile(releaseDir, "check-git-push.mjs", async () => {
      const result = await runOnAccount(account, env);
      expect(result.exitCode).toBe(0);
      expect(linesAbout(result.output, ".local/bin/git")).toEqual([
        expect.stringContaining("替身被改过"),
      ]);
      expect(linesAbout(result.output, ".local/bin/gh")).toEqual([
        expect.stringContaining("替身被改过"),
      ]);
    });
  });

  it("重装升级以后照样认得，不用改配置", async () => {
    const upgradeAccount = await createShimAccount(fx);
    const upgradeCheckout = join(fx.tempDir, "upgrade-checkout");
    await createFakeMainCheckout(upgradeCheckout);
    await writePrivateConfig(join(upgradeAccount.xdgConfig, "orca-board", "gitleaks-private.toml"));
    await writeConfig(upgradeAccount, ["~/.local/bin"]);
    const configPath = join(upgradeAccount.xdgConfig, "orca-board", "script-audit.toml");
    const configBefore = await readFile(configPath, "utf8");

    const firstInstall = await runInstallerCli(fx, upgradeAccount, ["--source-root", upgradeCheckout]);
    expect(firstInstall.code, firstInstall.stderr).toBe(0);
    const upgradeGit = join(upgradeAccount.home, ".local", "bin", "git");
    const upgradeGh = join(upgradeAccount.home, ".local", "bin", "gh");
    const firstMeta = readShimMeta(await readFile(upgradeGit, "utf8"));

    const env = await createStateEnv(upgradeAccount);
    expect((await runOnAccount(upgradeAccount, env, { weekly: true, now: day(0) })).exitCode).toBe(0);

    const hookPath = join(upgradeCheckout, "tools", "git-push-hooks", "pre-push");
    await writeFile(hookPath, `${await readFile(hookPath, "utf8")}\n# upgrade-marker\n`, "utf8");
    const secondInstall = await runInstallerCli(fx, upgradeAccount, ["--source-root", upgradeCheckout]);
    expect(secondInstall.code, secondInstall.stderr).toBe(0);
    const secondMeta = readShimMeta(await readFile(upgradeGit, "utf8"));
    const secondGhMeta = readShimMeta(await readFile(upgradeGh, "utf8"));
    expect(secondMeta.version).not.toBe(firstMeta.version);
    expect(secondMeta.digest).not.toBe(firstMeta.digest);
    expect(secondGhMeta.digest).toBe(secondMeta.digest);
    expect(await readFile(configPath, "utf8")).toBe(configBefore);

    const afterManual = await runOnAccount(upgradeAccount, env, { now: day(1) });
    expect(afterManual.exitCode).toBe(0);
    expect(linesAbout(afterManual.output, ".local/bin/git")).toEqual([]);
    expect(linesAbout(afterManual.output, ".local/bin/gh")).toEqual([]);

    const afterWeekly = await runOnAccount(upgradeAccount, env, { weekly: true, now: day(7) });
    expect(afterWeekly.exitCode).toBe(0);
    expect(afterWeekly.output).toContain("要处理 0 个");
  });

  it("别的脚本怎么列，一条不变（埋错：把目录里全部脚本都跳过）", async () => {
    const env = await createStateEnv(account);
    const plain = join(binDir, "plain.sh");
    const helper = join(binDir, "helper");
    const marked = join(binDir, "marked.sh");
    const closed = join(binDir, "closed.sh");
    const grown = join(binDir, "grown.sh");
    const otherGit = join(account.home, "other-bin", "git");
    const otherGh = join(account.home, "other-bin", "gh");

    await writeConfig(account, ["~/.local/bin", "~/other-bin"]);
    try {
      await withTempFiles(
        [
          [plain, script("echo plain")],
          [helper, script("echo helper")],
          [marked, markedScript(11, "echo marked")],
          [closed, markedScript(12, "echo closed")],
          [grown, markedScript(11, "echo one")],
          [otherGit, script("echo not own git")],
          [otherGh, script("echo not own gh")],
        ],
        async () => {
          await runOnAccount(account, env, { weekly: true, now: day(0) });
          await writeFile(grown, markedScript(11, "echo one", "echo two", "echo three"), "utf8");
          const result = await runOnAccount(account, env, { now: day(1) });
          expect(result.exitCode).toBe(0);
          expect(linesAbout(result.output, ".local/bin/plain.sh")).toEqual([
            expect.stringContaining("没有记号"),
          ]);
          expect(linesAbout(result.output, ".local/bin/helper")).toEqual([
            expect.stringContaining("没有记号"),
          ]);
          expect(linesAbout(result.output, ".local/bin/marked.sh")).toEqual([]);
          expect(linesAbout(result.output, ".local/bin/closed.sh")).toEqual([
            expect.stringContaining("#12 已关闭"),
          ]);
          expect(linesAbout(result.output, ".local/bin/grown.sh")).toEqual([
            expect.stringMatching(/改过.*多了?\s*2\s*行/u),
          ]);
          expect(linesAbout(result.output, "other-bin/git")).toEqual([
            expect.stringContaining("没有记号"),
          ]);
          expect(linesAbout(result.output, "other-bin/gh")).toEqual([
            expect.stringContaining("没有记号"),
          ]);
        },
      );
    } finally {
      await writeConfig(account, ["~/.local/bin"]);
    }
  });

  it("不改替身本身：不写过渡记号，防泄露检查一道不少", async () => {
    const gitText = await readFile(gitShim, "utf8");
    const ghText = await readFile(ghShim, "utf8");
    const markerWord = ["STOP", "GAP"].join("");
    expect(gitText).not.toContain(markerWord);
    expect(ghText).not.toContain(markerWord);

    const repo = await createPushRepo(fx);
    const cleanSha = await repo.commitOnRemoteMain("nothing private\n");
    const cleanPush = await pushMain(gitShim, repo, shimRunEnv);
    expect(cleanPush.code, cleanPush.stderr).toBe(0);
    expect(await repo.remoteMain()).toBe(cleanSha);

    const token = buildFakeGitHubToken();
    await repo.commitOnRemoteMain(`token=${token}\n`);
    const secretPush = await pushMain(gitShim, repo, shimRunEnv);
    expect(secretPush.code).not.toBe(0);
    expect(secretPush.stderr).toContain("github-pat");
    expect(secretPush.stdout + secretPush.stderr).not.toContain(token);
    expect(await repo.remoteMain()).toBe(cleanSha);

    await repo.commitOnRemoteMain("主机 fake-host-alpha-88\n");
    const privatePush = await pushMain(gitShim, repo, shimRunEnv);
    expect(privatePush.code).not.toBe(0);
    expect(privatePush.stderr).toContain("fake-private-host");
    expect(await repo.remoteMain()).toBe(cleanSha);

    const beforeCalls = (await observedGh.calls()).length;
    const cleanComment = ["issue", "comment", "61", "--body", "干净评论"];
    const passedGh = await spawnCommand({ bin: ghShim, args: cleanComment, cwd: fx.tempDir, env: shimRunEnv });
    expect(passedGh.code, passedGh.stderr).toBe(0);
    for (const [body, rule] of [
      [`含 ${token}`, "github-pat"],
      ["主机 fake-host-alpha-88", "fake-private-host"],
    ] as const) {
      const blockedGh = await spawnCommand({
        bin: ghShim,
        args: ["issue", "comment", "61", "--body", body],
        cwd: fx.tempDir,
        env: shimRunEnv,
      });
      expect(blockedGh.code).toBe(1);
      expect(blockedGh.stderr).toContain(rule);
      expect(blockedGh.stdout + blockedGh.stderr).not.toContain(token);
    }
    expect((await observedGh.calls()).slice(beforeCalls)).toEqual([cleanComment]);
  });
});

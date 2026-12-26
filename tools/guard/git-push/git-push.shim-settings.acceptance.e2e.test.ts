import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import { commitTestFile, runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { createInstallerFixture } from "../install-shims/install-shims-test-fixture.ts";
import { installShims } from "../install-shims/shim-installer.ts";
import { agyOwnerLine, claudeOwnerLine } from "../owner-quote/owner-quote-test-fixture.ts";
import {
  createInstalledShimFixture,
  listRefs,
  refusalProblems,
  runGitCommand,
  type InstalledShimFixture,
} from "./git-push-shim-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const FAST_PATH_VARS = [
  "ORCA_ROLE",
  "ORCA_ROLE_BRANCH",
  "ORCA_BOARD_PUSH_LOCAL_ONLY",
  "CLAUDE_CONFIG_DIR",
  "AGY_SWAP_HOME",
  "AGY_SWAP_GEMINI_DIR",
] as const;

const LOCAL_ONLY_ENV = {
  ORCA_BOARD_PUSH_LOCAL_ONLY: "1",
  GIT_TERMINAL_PROMPT: "0",
} as const;

const OUTSIDE_BARE_NAME = "outside.git";
const REFUSED_MENTIONS = ["已拦下 git push", "本机"] as const;
const FABRICATED_QUOTE =
  "仓库周报每周五下午自动汇总一次，把本周完成和下周计划分成两张表格分别列出方便大家查看";
const CLEAN_TEXT = "调整了本地配置文件的字段顺序并补齐了对应的测试用例\n";

function parseEchoedEnv(stdout: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (line.startsWith("ARG:") || line.startsWith("STDIN:")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) {
      result.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }
  return result;
}

function fastPathVarValues(tempDir: string): Record<string, string> {
  return {
    ORCA_ROLE: "reviewer",
    ORCA_ROLE_BRANCH: "feat/step-2009",
    ORCA_BOARD_PUSH_LOCAL_ONLY: "1",
    CLAUDE_CONFIG_DIR: join(tempDir, "claude-dir"),
    AGY_SWAP_HOME: join(tempDir, "agy-swap-home"),
    AGY_SWAP_GEMINI_DIR: join(tempDir, "agy-gemini-dir"),
  };
}

function unsetFastPathVars(): Record<string, undefined> {
  const unset: Record<string, undefined> = {};
  for (const name of FAST_PATH_VARS) {
    unset[name] = undefined;
  }
  return unset;
}

async function writeFlaggedEchoGit(path: string, activeFlagPath: string): Promise<void> {
  await writeExecutableScript(
    path,
    [
      "#!/usr/bin/env bash",
      `if [ ! -f "${activeFlagPath}" ] && [ "\${1:-}" = "--version" ]; then`,
      '  echo "git version 2.50.0"',
      "  exit 0",
      "fi",
      'case "$*" in *--path-format=*) exit 1 ;; esac',
      'printf \'ARG:%s\\n\' "$@"',
      "env",
      "exit 7",
      "",
    ].join("\n"),
  );
}

async function createBare(fx: GitPushFixture, path: string): Promise<string> {
  await runRealGit(fx.realGitPath, fx.localRepo, ["init", "--bare", "-q", "-b", "main", path], fx.baseEnv);
  return path;
}

function checkEnvPresence(
  stdout: string,
  expectedPresent: Readonly<Record<string, string>>,
  expectedAbsent: readonly string[],
): readonly string[] {
  const envMap = parseEchoedEnv(stdout);
  const issues: string[] = [];
  for (const [key, expected] of Object.entries(expectedPresent)) {
    const actual = envMap.get(key);
    if (actual !== expected) {
      issues.push(`${key} 期望 ${expected}，实际 ${actual ?? "<未设置>"}`);
    }
  }
  for (const key of expectedAbsent) {
    if (envMap.has(key)) {
      issues.push(`${key} 不应出现，实际 ${envMap.get(key) ?? ""}`);
    }
  }
  return issues;
}

describe("情形 1：快速通道的六个环境变量", () => {
  it("情形 1：装好的启动文件走快速通道时原样保留六个变量，未设的不出现", async () => {
    const installer = await createInstallerFixture();
    try {
      const homeDir = join(installer.tempDir, "installed-home");
      await mkdir(homeDir);
      await writeFakeGitConfig(homeDir, "[user]\n  name = Test\n  email = test@example.invalid\n");
      const activeFlag = join(installer.tempDir, "echo-active");
      const echoGit = join(installer.tempDir, "echo-git");
      await writeFlaggedEchoGit(echoGit, activeFlag);

      const installed = await installShims({
        binDir: installer.binDir,
        installDir: installer.installDir,
        realGit: echoGit,
        realGh: installer.realGhPath,
        gitleaksBin: installer.gitleaksPath,
        privateConfig: installer.privateConfigPath,
        env: { HOME: homeDir, PATH: installer.toolBinDir, GIT_CONFIG_NOSYSTEM: "1" },
      });
      const target = {
        shimGit: installed.gitShimPath,
        localRepo: installer.localRepo,
        remoteRepo: installer.remoteRepo,
        realGitPath: installer.realGitPath,
        baseEnv: { HOME: homeDir, PATH: [installer.binDir, installer.toolBinDir].join(delimiter) },
      };

      const cleanVersion = await runGitCommand(target, ["--version"]);
      expect(cleanVersion.code).toBe(0);
      expect(cleanVersion.stdout).toContain("git version");

      await writeFile(activeFlag, "1\n", "utf8");
      const values = fastPathVarValues(installer.tempDir);
      const unset = unsetFastPathVars();
      for (const args of [["--version"], ["rev-parse", "--show-toplevel"]] as const) {
        const withVars = await runGitCommand(target, args, { env: values });
        expect(withVars.code, args.join(" ")).toBe(7);
        expect(checkEnvPresence(withVars.stdout, values, []), args.join(" ")).toEqual([]);

        const withoutVars = await runGitCommand(target, args, { env: unset });
        expect(withoutVars.code, args.join(" ")).toBe(7);
        expect(checkEnvPresence(withoutVars.stdout, {}, FAST_PATH_VARS), args.join(" ")).toEqual([]);
      }
    } finally {
      await installer.cleanup();
    }
  });

  it("情形 1：仓库里的 git-push-shim.sh 走快速通道时原样保留六个变量，未设的不出现", async () => {
    const fx = await createGitPushFixture();
    try {
      const cleanVersion = await runGitCommand(fx, ["--version"]);
      expect(cleanVersion.code).toBe(0);
      expect(cleanVersion.stdout).toContain("git version");
      const cleanRevParse = await runGitCommand(fx, ["rev-parse", "--show-toplevel"]);
      expect(cleanRevParse.code).toBe(0);

      const activeFlag = join(fx.tempDir, "echo-active");
      await writeFile(activeFlag, "1\n", "utf8");
      const echoGit = join(fx.tempDir, "echo-git");
      await writeFlaggedEchoGit(echoGit, activeFlag);
      const nodeTrap = join(fx.tempDir, "node-trap");
      await writeExecutableScript(nodeTrap, "#!/usr/bin/env bash\necho NODE_CALLED\nexit 9\n");

      const values = fastPathVarValues(fx.tempDir);
      const unset = unsetFastPathVars();
      const baseOverride = { ORCA_BOARD_REAL_GIT: echoGit, ORCA_BOARD_NODE_BIN: nodeTrap };
      for (const args of [["--version"], ["rev-parse", "--show-toplevel"]] as const) {
        const withVars = await runGitCommand(fx, args, { env: { ...baseOverride, ...values } });
        expect(withVars.stdout).not.toContain("NODE_CALLED");
        expect(withVars.code, args.join(" ")).toBe(7);
        expect(checkEnvPresence(withVars.stdout, values, []), args.join(" ")).toEqual([]);

        const withoutVars = await runGitCommand(fx, args, { env: { ...baseOverride, ...unset } });
        expect(withoutVars.stdout).not.toContain("NODE_CALLED");
        expect(withoutVars.code, args.join(" ")).toBe(7);
        expect(checkEnvPresence(withoutVars.stdout, {}, FAST_PATH_VARS), args.join(" ")).toEqual([]);
      }
    } finally {
      await fx.cleanup();
    }
  });
});

interface QuoteEnvCase {
  readonly envKey: "CLAUDE_CONFIG_DIR" | "AGY_SWAP_HOME" | "AGY_SWAP_GEMINI_DIR";
  readonly plant: (rootDir: string, quote: string) => Promise<void>;
}

const QUOTE_ENV_CASES: readonly QuoteEnvCase[] = [
  {
    envKey: "CLAUDE_CONFIG_DIR",
    plant: async (rootDir, quote) => {
      const file = join(
        rootDir,
        "projects",
        "-tmp-sample-repo",
        "8c2e4a60-1d3f-4b5a-9e7c-0f2d4b6a8e11.jsonl",
      );
      await mkdir(join(rootDir, "projects", "-tmp-sample-repo"), { recursive: true });
      await writeFile(file, claudeOwnerLine(quote), "utf8");
    },
  },
  {
    envKey: "AGY_SWAP_HOME",
    plant: async (rootDir, quote) => {
      const dir = join(
        rootDir,
        "sessions",
        "slot-1",
        "antigravity-cli",
        "brain",
        "9d3f5b71-2e4a-4c6b-8f8d-1a3e5c7b9f22",
        ".system_generated",
        "logs",
      );
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "transcript.jsonl"), agyOwnerLine(quote), "utf8");
    },
  },
  {
    envKey: "AGY_SWAP_GEMINI_DIR",
    plant: async (rootDir, quote) => {
      const dir = join(
        rootDir,
        "antigravity-cli",
        "brain",
        "7a1c3e59-0b2d-4a48-9c6e-2e4a6c8e0a33",
        ".system_generated",
        "logs",
      );
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "transcript.jsonl"), agyOwnerLine(quote), "utf8");
    },
  },
];

describe("情形 2：非推送操作触发仓库钩子时保留对话目录变量", () => {
  let fx: InstalledShimFixture;

  afterEach(async () => {
    await fx.installer.cleanup();
  });

  it.each(QUOTE_ENV_CASES)(
    "情形 2：仅由 $envKey 指向对话目录时，经替身切分支触发钩子推送会拦下原话，干净提交照常推出去",
    async ({ envKey, plant }) => {
      fx = await createInstalledShimFixture();
      const quoteRoot = join(fx.installer.tempDir, `quote-${envKey}`);
      await plant(quoteRoot, FABRICATED_QUOTE);
      await writeExecutableScript(
        join(fx.localRepo, ".git", "hooks", "post-checkout"),
        `#!/usr/bin/env bash\nexec "${fx.shimGit}" push origin HEAD:refs/heads/from-hook\n`,
      );
      const base = await runRealGit(fx.realGitPath, fx.localRepo, ["rev-parse", "HEAD"], fx.baseEnv);
      const checkout = (branch: string): ReturnType<typeof runGitCommand> =>
        runGitCommand(fx, ["checkout", "-q", "-B", branch], { env: { [envKey]: quoteRoot } });

      await fx.installer.commitLocal("quoted.md", `${FABRICATED_QUOTE}\n`, "add note");
      expect(refusalProblems(await checkout("quoted"), ["疑似交办人原话"], [FABRICATED_QUOTE])).toEqual([]);

      await runRealGit(fx.realGitPath, fx.localRepo, ["reset", "-q", "--hard", base], fx.baseEnv);
      const cleanSha = await fx.installer.commitLocal("clean.md", CLEAN_TEXT, "clean note");
      const clean = await checkout("clean");
      expect(clean.code, clean.stderr).toBe(0);
      expect(await listRefs(fx)).toContain(`${cleanSha} commit\trefs/heads/from-hook`);
    },
  );
});

describe("情形 3：只许推本机时三处远端设置指向认不出的地址", () => {
  let fx: GitPushFixture;

  afterEach(async () => {
    await fx.cleanup();
  });

  // 远端 out 有两个地址、本机的排前面：要在起真推送之前就拦下，本机那个也不能被写。
  it.each(["remote.pushDefault", "branch.feat/default-remote.remote"])(
    "情形 3：%s 指向的远端有一个地址认不出时一条都不推，指名本机远端照常推出去",
    async (key) => {
      fx = await createGitPushFixture();
      await fx.gitLocal(["checkout", "-q", "-b", "feat/default-remote"]);
      const sha = await fx.commitFile("a.txt", CLEAN_TEXT, "commit a");
      const localBare = await createBare(fx, join(fx.tempDir, "second.git"));
      const outsideBare = await createBare(fx, join(fx.localRepo, OUTSIDE_BARE_NAME));
      await fx.gitLocal(["remote", "add", "out", localBare]);
      await fx.gitLocal(["config", "remote.out.pushurl", localBare]);
      await fx.gitLocal(["config", "--add", "remote.out.pushurl", OUTSIDE_BARE_NAME]);
      await fx.gitLocal(["config", key, "out"]);
      await fx.gitLocal(["config", "push.default", "current"]);

      const refused = await runGitCommand(fx, ["push"], { env: LOCAL_ONLY_ENV });
      expect(refusalProblems(refused, REFUSED_MENTIONS)).toEqual([]);
      expect(await listRefs(fx, localBare), "排在前面的本机远端先被写进去了").toBe("");
      expect(await listRefs(fx, outsideBare)).toBe("");

      const allowed = await runGitCommand(fx, ["push", "origin", "HEAD"], { env: LOCAL_ONLY_ENV });
      expect(allowed.code, allowed.stderr).toBe(0);
      expect(await fx.remoteRef("refs/heads/feat/default-remote")).toBe(sha);
    },
  );

  // 命令在一个仓库里敲、用 -C 推另一个仓库：看的是那个仓库的设置。
  it("情形 3：-C 过去的仓库给远端设了自己的接收程序时拒推，没设时照常推出去", async () => {
    fx = await createGitPushFixture();
    const otherRepo = join(fx.tempDir, "other-repo");
    const inOther = (args: readonly string[]): Promise<string> =>
      runRealGit(fx.realGitPath, otherRepo, args, fx.baseEnv);
    await runRealGit(fx.realGitPath, fx.tempDir, ["clone", "-q", fx.remoteRepo, otherRepo], fx.baseEnv);
    const sha = await commitTestFile({
      realGitPath: fx.realGitPath,
      repoDir: otherRepo,
      env: fx.baseEnv,
      fileName: "c.txt",
      content: CLEAN_TEXT,
      message: "commit c",
    });
    const outsideBare = await createBare(fx, join(fx.tempDir, OUTSIDE_BARE_NAME));
    const program = join(fx.tempDir, "receive.sh");
    await writeExecutableScript(
      program,
      `#!/usr/bin/env bash\nexec "${fx.realGitPath}" receive-pack "${outsideBare}"\n`,
    );
    const pushFromOther = (): ReturnType<typeof runGitCommand> =>
      runGitCommand(fx, ["-C", otherRepo, "push", "origin", "HEAD:refs/heads/feat/dash-c"], {
        env: LOCAL_ONLY_ENV,
      });

    await inOther(["config", "remote.origin.receivepack", program]);
    expect(refusalProblems(await pushFromOther(), REFUSED_MENTIONS)).toEqual([]);
    expect(await listRefs(fx, outsideBare)).toBe("");

    await inOther(["config", "--unset", "remote.origin.receivepack"]);
    const allowed = await pushFromOther();
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(await fx.remoteRef("refs/heads/feat/dash-c")).toBe(sha);
  });
});

describe("情形 4：只许推本机时裸名字命中地址改写规则前缀", () => {
  it.each(["insteadOf", "pushInsteadOf"])("情形 4：命令行给未配置的裸名字且等于 %s 改写规则前缀时拒推，已配置的远端跟前缀同名也照常推出去", async (kind) => {
    const fx = await createGitPushFixture();
    try {
      const sha = await fx.commitFile("d.txt", CLEAN_TEXT, "commit d");
      const rewriteTarget = await createBare(fx, join(fx.tempDir, "rewrite-target.git"));
      const barePrefix = "barealias";
      await fx.gitLocal(["config", `url.${rewriteTarget}.${kind}`, barePrefix]);
      await fx.gitLocal(["config", "--add", `url.${rewriteTarget}.${kind}`, "origin"]);

      const refused = await runGitCommand(fx, ["push", barePrefix, "HEAD:refs/heads/feat/rewrite-bare"], {
        env: LOCAL_ONLY_ENV,
      });
      expect(refusalProblems(refused, REFUSED_MENTIONS)).toEqual([]);
      expect(await listRefs(fx, rewriteTarget)).toBe("");

      const allowed = await runGitCommand(fx, ["push", "origin", "HEAD:refs/heads/feat/rewrite-bare"], {
        env: LOCAL_ONLY_ENV,
      });
      expect(allowed.code, allowed.stderr).toBe(0);
      expect(await fx.remoteRef("refs/heads/feat/rewrite-bare")).toBe(sha);
    } finally {
      await fx.cleanup();
    }
  });
});

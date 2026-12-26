import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import { runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { createInstallerFixture } from "../install-shims/install-shims-test-fixture.ts";
import { installShims } from "../install-shims/shim-installer.ts";
import { agyOwnerLine, claudeOwnerLine } from "../owner-quote/owner-quote-test-fixture.ts";
import {
  listRefs,
  refusalProblems,
  runGitCommand,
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
  it.each(QUOTE_ENV_CASES)(
    "情形 2：仅由 $envKey 指向对话目录时，经替身提交触发钩子推送会拦下原话，干净提交照常推出去",
    async ({ envKey, plant }) => {
      const fx = await createGitPushFixture();
      try {
        const xdgDataHome = join(fx.tempDir, "empty-xdg-data");
        const xdgCacheHome = join(fx.tempDir, "fresh-xdg-cache");
        const quoteRoot = join(fx.tempDir, `quote-${envKey}`);
        await mkdir(xdgDataHome, { recursive: true });
        await mkdir(xdgCacheHome, { recursive: true });
        await plant(quoteRoot, FABRICATED_QUOTE);

        const hookExitFile = join(fx.tempDir, "hook-exit.txt");
        const hookStderrFile = join(fx.tempDir, "hook-stderr.txt");
        const hookBranchFile = join(fx.tempDir, "hook-branch.txt");
        await writeExecutableScript(
          join(fx.localRepo, ".git", "hooks", "post-commit"),
          [
            "#!/usr/bin/env bash",
            `target="$(cat "${hookBranchFile}")"`,
            `"${fx.shimGit}" push origin "HEAD:refs/heads/\${target}" 2>"${hookStderrFile}"`,
            `printf '%s' "$?" >"${hookExitFile}"`,
            "exit 0",
            "",
          ].join("\n"),
        );

        const hookEnv = {
          XDG_DATA_HOME: xdgDataHome,
          XDG_CACHE_HOME: xdgCacheHome,
          [envKey]: quoteRoot,
        };

        await writeFile(hookBranchFile, "quoted-from-hook", "utf8");
        await writeFile(join(fx.localRepo, "quoted.md"), `${FABRICATED_QUOTE}\n`, "utf8");
        await fx.gitLocal(["add", "quoted.md"]);
        const beforeQuoted = await listRefs(fx);
        const quotedCommit = await runGitCommand(fx, ["commit", "-q", "-m", "add note"], { env: hookEnv });
        expect(quotedCommit.code).toBe(0);
        expect(existsSync(hookExitFile)).toBe(true);
        const quotedExit = (await readFile(hookExitFile, "utf8")).trim();
        const quotedStderr = await readFile(hookStderrFile, "utf8");
        expect(quotedExit, quotedStderr).not.toBe("0");
        expect(quotedStderr).toContain("疑似交办人原话");
        expect(quotedStderr).not.toContain(FABRICATED_QUOTE);
        expect(await listRefs(fx)).toBe(beforeQuoted);

        await writeFile(hookBranchFile, "clean-from-hook", "utf8");
        await writeFile(join(fx.localRepo, "clean.md"), CLEAN_TEXT, "utf8");
        await fx.gitLocal(["add", "clean.md"]);
        const cleanCommit = await runGitCommand(fx, ["commit", "-q", "-m", "clean note"], { env: hookEnv });
        expect(cleanCommit.code).toBe(0);
        const cleanExit = (await readFile(hookExitFile, "utf8")).trim();
        const cleanStderr = await readFile(hookStderrFile, "utf8");
        expect(cleanExit, cleanStderr).toBe("0");
        expect(await fx.remoteRef("refs/heads/clean-from-hook")).toBe(
          await fx.gitLocal(["rev-parse", "HEAD"]),
        );
      } finally {
        await fx.cleanup();
      }
    },
  );
});

describe("情形 3：只许推本机时三处远端设置指向认不出的地址", () => {
  let fx: GitPushFixture;

  afterEach(async () => {
    await fx.cleanup();
  });

  it("情形 3：remote.pushDefault 指向认不出的裸名字时拒推，指名本机远端照常推出去", async () => {
    fx = await createGitPushFixture();
    await fx.gitLocal(["checkout", "-q", "-b", "feat/default-remote"]);
    const sha = await fx.commitFile("a.txt", CLEAN_TEXT, "commit a");
    const outsideBare = await createBare(fx, join(fx.localRepo, OUTSIDE_BARE_NAME));
    await fx.gitLocal(["config", "remote.pushDefault", OUTSIDE_BARE_NAME]);
    await fx.gitLocal(["config", "push.default", "current"]);

    const refused = await runGitCommand(fx, ["push"], { env: LOCAL_ONLY_ENV });
    expect(refusalProblems(refused, REFUSED_MENTIONS)).toEqual([]);
    expect(await listRefs(fx, outsideBare)).toBe("");

    const allowed = await runGitCommand(fx, ["push", "origin", "HEAD:refs/heads/feat/default-remote"], {
      env: LOCAL_ONLY_ENV,
    });
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(await fx.remoteRef("refs/heads/feat/default-remote")).toBe(sha);
  });

  it("情形 3：branch.<名>.remote 指向认不出的裸名字时拒推，指名本机远端照常推出去", async () => {
    fx = await createGitPushFixture();
    await fx.gitLocal(["checkout", "-q", "-b", "feat/branch-remote"]);
    const sha = await fx.commitFile("b.txt", CLEAN_TEXT, "commit b");
    const outsideBare = await createBare(fx, join(fx.localRepo, OUTSIDE_BARE_NAME));
    await fx.gitLocal(["config", "branch.feat/branch-remote.remote", OUTSIDE_BARE_NAME]);
    await fx.gitLocal(["config", "push.default", "current"]);

    const refused = await runGitCommand(fx, ["push"], { env: LOCAL_ONLY_ENV });
    expect(refusalProblems(refused, REFUSED_MENTIONS)).toEqual([]);
    expect(await listRefs(fx, outsideBare)).toBe("");

    const allowed = await runGitCommand(fx, ["push", "origin", "HEAD:refs/heads/feat/branch-remote"], {
      env: LOCAL_ONLY_ENV,
    });
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(await fx.remoteRef("refs/heads/feat/branch-remote")).toBe(sha);
  });

  it("情形 3：用 -C 指到另一仓且其远端指向认不出的裸名字时拒推，指向本机仓时照常推出去", async () => {
    fx = await createGitPushFixture();
    const otherRepo = join(fx.tempDir, "other-repo");
    await runRealGit(fx.realGitPath, fx.tempDir, ["clone", "-q", fx.remoteRepo, otherRepo], fx.baseEnv);
    const otherBare = await createBare(fx, join(otherRepo, OUTSIDE_BARE_NAME));
    await runRealGit(fx.realGitPath, otherRepo, ["config", "user.name", "Test"], fx.baseEnv);
    await runRealGit(fx.realGitPath, otherRepo, ["config", "user.email", "test@example.invalid"], fx.baseEnv);
    await writeFile(join(otherRepo, "c.txt"), CLEAN_TEXT, "utf8");
    await runRealGit(fx.realGitPath, otherRepo, ["add", "c.txt"], fx.baseEnv);
    await runRealGit(fx.realGitPath, otherRepo, ["commit", "-q", "-m", "commit c"], fx.baseEnv);
    const otherSha = await runRealGit(fx.realGitPath, otherRepo, ["rev-parse", "HEAD"], fx.baseEnv);

    await runRealGit(fx.realGitPath, otherRepo, ["remote", "set-url", "origin", OUTSIDE_BARE_NAME], fx.baseEnv);
    const refused = await runGitCommand(
      fx,
      ["-C", otherRepo, "push", "origin", "HEAD:refs/heads/feat/dash-c"],
      { env: LOCAL_ONLY_ENV },
    );
    expect(refusalProblems(refused, REFUSED_MENTIONS)).toEqual([]);
    expect(await listRefs(fx, otherBare)).toBe("");

    await runRealGit(fx.realGitPath, otherRepo, ["remote", "set-url", "origin", fx.remoteRepo], fx.baseEnv);
    const allowed = await runGitCommand(
      fx,
      ["-C", otherRepo, "push", "origin", "HEAD:refs/heads/feat/dash-c"],
      { env: LOCAL_ONLY_ENV },
    );
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(await fx.remoteRef("refs/heads/feat/dash-c")).toBe(otherSha);
  });
});

describe("情形 4：只许推本机时裸名字命中地址改写规则前缀", () => {
  it("情形 4：命令行给未配置的裸名字且等于改写规则前缀时拒推，已配置的远端照常推出去", async () => {
    const fx = await createGitPushFixture();
    try {
      const sha = await fx.commitFile("d.txt", CLEAN_TEXT, "commit d");
      const rewriteTarget = await createBare(fx, join(fx.tempDir, "rewrite-target.git"));
      const barePrefix = "barealias";
      await fx.gitLocal(["config", `url.${rewriteTarget}.insteadOf`, barePrefix]);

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

// gh 外发查交办人原话的各种枚举，在测试进程里跑：外发写法、编码、放行码每一项绑定、对话和清单读不了。
// 经真替身的代表在 outbound-github.owner-quote.acceptance.e2e.test.ts 里。
import { chmodSync, existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import { GH_REPOS, GIT_ISOLATION_ENV, commitFiles, git, httpsUrl } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { defaultExcludeFileIn, writeExcludeList } from "../owner-quote/owner-quote-role-test-fixture.ts";
import {
  CLEAN_TEXTS,
  DECOY_QUOTE,
  EXPECTED_SELF_CHECK,
  PASS_ENV,
  QUOTE,
  readPassCode,
  selfCheckFixture,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { listCacheFiles } from "../owner-quote/owner-quote-test-fixture.ts";
import { NO_GIT_ENV, PRIVATE_WORD, blocked, openQuoteGuard, passed, utf16be, utf16le, type QuoteGuard } from "./outbound-quote-test-fixture.ts";

const comment = (body: string): readonly string[] => ["issue", "comment", "7", "--body", body];

const markdown = (line: string): string => `## Weekly sync notes (v2.3)\n\n- Status: tests are green.\n- Note: ${line}\n`;
const json = (line: string): string => `${JSON.stringify({ Title: "Weekly sync notes (v2.3)", Body: `- Note: ${line}` }, null, 2)}\n`;
const withBom = (bom: readonly number[], bytes: Buffer): Buffer => Buffer.concat([Buffer.from(bom), bytes]);

let guard: QuoteGuard<OwnerQuoteHome>;

afterEach(cleanupGuardTempDirs);

it("夹具自检：默认位置下的对话挑出 4 句原话、诱饵对话 2 句，参考比对判得对", async () => {
  guard = await openQuoteGuard();
  expect(selfCheckFixture(guard.home)).toEqual(EXPECTED_SELF_CHECK);
});

it("ORCA_BOARD_REAL_GIT 是空的、PATH 里也没有 git：原话照查，带原话的拦下，干净的放行", async () => {
  guard = await openQuoteGuard({ ORCA_BOARD_REAL_GIT: "" });
  const viaFile = async (text: string) => ["pr", "comment", "5", "--body-file", await guard.writeText("body.md", text)];
  for (const args of [comment(QUOTE.commitMsg), await viaFile(QUOTE.ghFile)]) {
    const res = await guard.check(args);
    expect(res.outcome, res.stderr).toEqual(blocked("原话"));
  }
  for (const args of [comment(CLEAN_TEXTS[0]), await viaFile(CLEAN_TEXTS[1])]) {
    const res = await guard.check(args);
    expect(res.outcome, res.stderr).toEqual(passed(args));
  }
});

it.each([
  { label: "没隔离 git 配置", isolation: {} },
  { label: "隔离了 git 配置", isolation: GIT_ISOLATION_ENV },
])("$label，不带编号的 gh pr comment 认当前分支：切了分支旧码照拦，切回来才认", async ({ isolation }) => {
  guard = await openQuoteGuard(isolation);
  const cwd = join(guard.tempDir, "branch-repo");
  await mkdir(cwd);
  await git(guard.git, cwd, ["init", "-q", "-b", "feat-one"]);
  await commitFiles(guard.git, cwd, { "a.txt": "a\n" }, "init");
  const args = ["pr", "comment", "--body", `同步：${QUOTE.ghBody}`];
  const env = { [PASS_ENV]: readPassCode((await guard.check(args, { cwd })).stderr) };
  await git(guard.git, cwd, ["checkout", "-q", "-b", "feat-two"]);
  const switched = await guard.check(args, { cwd, env });
  expect(switched.outcome, switched.stderr).toEqual(blocked("原话"));
  await git(guard.git, cwd, ["checkout", "-q", "feat-one"]);
  expect((await guard.check(args, { cwd, env })).outcome).toEqual(passed(args));
});

it("没写目标仓库时，放行码认远端网址、分支对应的 PR 和 GH_HOST：换了哪样旧码都照拦，换回来才认", async () => {
  guard = await openQuoteGuard();
  const cwd = join(guard.tempDir, "target-repo");
  await mkdir(cwd);
  await git(guard.git, cwd, ["init", "-q", "-b", "feat"]);
  await commitFiles(guard.git, cwd, { "a.txt": "a\n" }, "init");
  const settings = [
    { key: "remote.origin.url", before: httpsUrl(GH_REPOS.httpsQ), after: httpsUrl(GH_REPOS.otherClean) },
    { key: "branch.feat.merge", before: "refs/pull/5/head", after: "refs/pull/6/head" },
    { key: "branch.feat.github-pr-owner-number", before: "org-a#repo-1#5", after: "org-a#repo-1#6" },
  ];
  const set = (key: string, value: string) => git(guard.git, cwd, ["config", key, value]);
  for (const { key, before } of settings) await set(key, before);
  const args = ["pr", "comment", "--body", `同步：${QUOTE.ghBody}`];
  const pass = { [PASS_ENV]: readPassCode((await guard.check(args, { cwd })).stderr) };
  for (const { key, before, after } of settings) {
    await set(key, after);
    const changed = await guard.check(args, { cwd, env: pass });
    expect(changed.outcome, `${key}：${changed.stderr}`).toEqual(blocked("原话"));
    await set(key, before);
  }
  const otherHost = await guard.check(args, { cwd, env: { ...pass, GH_HOST: "ghe.example.invalid" } });
  expect(otherHost.outcome, otherHost.stderr).toEqual(blocked("原话"));
  expect((await guard.check(args, { cwd, env: pass })).outcome).toEqual(passed(args));
});

it("没有真 git 的机器上，放行码认所在目录：换到另一个目录旧码照拦", async () => {
  guard = await openQuoteGuard(NO_GIT_ENV);
  const args = ["pr", "comment", "5", "--body", `同步：${QUOTE.ghBody}`];
  const pass = { [PASS_ENV]: readPassCode((await guard.check(args)).stderr) };
  const cwd = join(guard.tempDir, "other-dir");
  await mkdir(cwd);
  const moved = await guard.check(args, { cwd, env: pass });
  expect(moved.outcome, moved.stderr).toEqual(blocked("原话"));
  expect((await guard.check(args, { env: pass })).outcome).toEqual(passed(args));
});

/** 平常机器有真 git、不隔离 git 配置；没装或没配真 git 的机器也要照样查。组里每条测试两种机器各跑一遍。 */
function onEachMachine(topic: string, defineTests: () => void): void {
  describe.each([
    { machine: "平常机器", env: {} },
    { machine: "ORCA_BOARD_REAL_GIT 没设、PATH 里也没有 git 的机器", env: NO_GIT_ENV },
  ])(`$machine，${topic}`, ({ env }) => {
    beforeEach(async () => {
      guard = await openQuoteGuard(env);
    });
    defineTests();
  });
}

onEachMachine("外发写法", () => {
  it("命令行正文、标题带原话都拦，Claude Code 和 agy 对话里的都查得到；只引 AI 回话、零星同字的放行", async () => {
    for (const args of [
      comment(`复述一下：${QUOTE.commitMsg}`),
      comment(`复述一下：${QUOTE.fileLine}`),
      ["pr", "create", "--title", QUOTE.ghBody, "--body", CLEAN_TEXTS[0]],
    ]) {
      const res = await guard.check(args);
      expect(res.outcome, res.stderr).toEqual(blocked("原话"));
    }
    for (const text of CLEAN_TEXTS) {
      for (const args of [comment(text), ["pr", "create", "--title", "调整发布脚本", "--body", text]]) {
        const res = await guard.check(args);
        expect(res.outcome, res.stderr).toEqual(passed(args));
      }
    }
  });

  /** 四种 UTF-16 怎么认由 binary-text.test.ts 测全；这里每条外发路径各配一种，看读到的字节有没有送去查。 */
  it.each([
    { label: "--body-file <文件>", render: markdown, args: (f: string) => ["pr", "comment", "5", "--body-file", f], encode: utf16le },
    { label: "-F <文件>", render: markdown, args: (f: string) => ["issue", "comment", "7", "-F", f], encode: utf16be },
    {
      label: "gh api --input <文件>",
      render: json,
      args: (f: string) => ["api", "repos/fake-owner/fake-repo/issues/1/comments", "--input", f],
      encode: (t: string) => withBom([0xff, 0xfe], utf16le(t)),
    },
    { label: "pr create --recover <文件>", render: json, args: (f: string) => ["pr", "create", "--recover", f], encode: utf16le },
    { label: "pr create --recover=<文件>", render: json, args: (f: string) => ["pr", "create", `--recover=${f}`], encode: utf16be },
    { label: "issue create --recover <文件>", render: json, args: (f: string) => ["issue", "create", "--recover", f], encode: utf16be },
    {
      label: "issue create --recover=<文件>",
      render: json,
      args: (f: string) => ["issue", "create", `--recover=${f}`],
      encode: (t: string) => withBom([0xfe, 0xff], utf16be(t)),
    },
    { label: "标准输入 -", render: markdown, args: () => ["issue", "comment", "7", "--body-file", "-"], encode: utf16be, viaStdin: true },
  ])("$label 的 UTF-8、UTF-16 内容都送去查原话、密钥和私人词：带原话的拦下，干净的放行", async ({ render, args, encode, viaStdin }) => {
    for (const toBytes of [(t: string) => Buffer.from(t, "utf8"), encode]) {
      const send = async (line: string) => {
        const bytes = toBytes(render(line));
        const sent = args(await guard.writeText("payload.txt", bytes));
        return { bytes, sent, res: await guard.check(sent, viaStdin === true ? { stdin: bytes } : {}) };
      };
      const dirty = await send(QUOTE.ghFile);
      expect(dirty.res.outcome, dirty.res.stderr).toEqual(blocked("原话"));
      expect(dirty.res.scanned.default).toContain(render(QUOTE.ghFile));
      expect(dirty.res.scanned.private).toContain(render(QUOTE.ghFile));
      const clean = await send(CLEAN_TEXTS[0]);
      expect(clean.res.outcome, clean.res.stderr).toEqual(passed(clean.sent));
      expect(clean.res.stdinBytes).toEqual(viaStdin === true ? clean.bytes : null);
    }
  });
});

onEachMachine("密钥、私人词和读不了的恢复文件", () => {
  it("开着原话检查时，命令行正文里不带原话的假密钥照拦", async () => {
    const secret = await guard.check(["pr", "comment", "2", "--body", `token=${buildFakeGitHubToken()}`], { realGitleaks: true });
    expect(secret.outcome, secret.stderr).toEqual(blocked("密钥"));
  });

  it("开着原话检查时，命令行正文里不带原话的私人词照拦", async () => {
    const privateWord = await guard.check(comment(`部署在 ${PRIVATE_WORD} 上`), { realGitleaks: true });
    expect(privateWord.outcome, privateWord.stderr).toEqual(blocked("私人词"));
  });

  const both = `token=${buildFakeGitHubToken()}\ndeploy target is ${PRIVATE_WORD}\n`;

  it("开着原话检查时，UTF-16 恢复文件里不带原话的假密钥、私人词照拦", async () => {
    const recover = await guard.writeText("recover.json", utf16le(both));
    const file = await guard.check(["issue", "create", "--recover", recover], { realGitleaks: true });
    expect(file.outcome, file.stderr).toEqual(blocked("密钥", "私人词"));
  });

  it("开着原话检查时，UTF-16 标准输入里不带原话的假密钥、私人词照拦", async () => {
    const stdin = await guard.check(["pr", "comment", "5", "--body-file", "-"], { realGitleaks: true, stdin: utf16be(both) });
    expect(stdin.outcome, stdin.stderr).toEqual(blocked("密钥", "私人词"));
  });

  it("恢复文件不存在、是个目录：读不了就拦", async () => {
    const dir = join(guard.tempDir, "recover-dir.json");
    await mkdir(dir);
    for (const target of [join(guard.tempDir, "no-such.json"), dir]) {
      for (const args of [["pr", "create", "--recover", target], ["issue", "create", `--recover=${target}`]]) {
        const res = await guard.check(args);
        expect(res.outcome, res.stderr).toEqual(blocked("查不了"));
      }
    }
  });
});

onEachMachine("放行码", () => {
  it.each([
    { label: "正文", args: comment(`按要求：${QUOTE.ghBody}。另外补一句。`), env: {} },
    { label: "编号", args: ["issue", "comment", "8", "--body", `按要求：${QUOTE.ghBody}`], env: {} },
    { label: "-R", args: ["-R", "org-b/repo-2", ...comment(`按要求：${QUOTE.ghBody}`)], env: {} },
    { label: "GH_REPO", args: comment(`按要求：${QUOTE.ghBody}`), env: { GH_REPO: "org-b/repo-2" } },
    { label: "GH_HOST", args: comment(`按要求：${QUOTE.ghBody}`), env: { GH_HOST: "ghe.example.invalid" } },
    {
      label: "绑定仓库（原来的仓库成了别名）",
      args: comment(`按要求：${QUOTE.ghBody}`),
      env: { ORCA_BOARD_BOUND_REPO: "org-b/repo-2", ORCA_BOARD_BOUND_REPO_ALIASES: "org-a/repo-1" },
    },
  ])("放行码只认原来那条命令：换了$label，旧码照拦", async ({ args, env }) => {
    const original = comment(`按要求：${QUOTE.ghBody}`);
    const baseEnv = { GH_REPO: "org-a/repo-1" };
    const pass = { [PASS_ENV]: readPassCode((await guard.check(original, { env: baseEnv })).stderr) };
    const same = await guard.check(original, { env: { ...baseEnv, ...pass } });
    expect(same.outcome, same.stderr).toEqual(passed(original));
    const changed = await guard.check(args, { env: { ...baseEnv, ...env, ...pass } });
    expect(changed.outcome, changed.stderr).toEqual(blocked("原话"));
  });

  it("放行码认恢复文件的内容、标准输入的内容：改了就照拦", async () => {
    const text = `按要求：${QUOTE.ghFile}。`;
    const recover = ["pr", "create", "--recover", await guard.writeText("recover.json", json(text))];
    const recoverPass = { [PASS_ENV]: readPassCode((await guard.check(recover)).stderr) };
    expect((await guard.check(recover, { env: recoverPass })).outcome).toEqual(passed(recover));
    await guard.writeText("recover.json", json(`${text}另外补一句。`));
    expect((await guard.check(recover, { env: recoverPass })).outcome).toEqual(blocked("原话"));

    const viaStdin = ["pr", "comment", "9", "--body-file", "-"];
    const stdin = Buffer.from(text);
    const stdinPass = { [PASS_ENV]: readPassCode((await guard.check(viaStdin, { stdin })).stderr) };
    expect((await guard.check(viaStdin, { stdin, env: stdinPass })).outcome).toEqual(passed(viaStdin));
    const changed = await guard.check(viaStdin, { stdin: Buffer.from(`${text}另外补一句。`), env: stdinPass });
    expect(changed.outcome, changed.stderr).toEqual(blocked("原话"));
  });
});

onEachMachine("对话和排除清单", () => {
  it("对话文件、对话目录没读权限：干净文字也拦，报错不带对话路径；对话目录根本不存在：照常放行", async () => {
    const [claudeFile = ""] = guard.home.conversationFiles;
    for (const target of [claudeFile, dirname(claudeFile)]) {
      const readable = target === claudeFile ? 0o644 : 0o755;
      chmodSync(target, 0o000);
      try {
        const res = await guard.check(comment(CLEAN_TEXTS[0]));
        expect(res.outcome, res.stderr).toEqual(blocked("查不了"));
      } finally {
        chmodSync(target, readable);
      }
    }
    const emptyHome = join(guard.tempDir, "empty-home");
    await mkdir(emptyHome);
    const env = { HOME: emptyHome, XDG_DATA_HOME: join(guard.tempDir, "missing-data"), XDG_CACHE_HOME: join(guard.tempDir, "empty-cache") };
    const missing = await guard.check(comment(CLEAN_TEXTS[0]), { env });
    expect(missing.outcome, missing.stderr).toEqual(passed(comment(CLEAN_TEXTS[0])));
  });

  it("只读默认位置：别处对话里的原话放行，缓存建在 XDG_CACHE_HOME 下", async () => {
    for (const quote of Object.values(DECOY_QUOTE)) {
      const res = await guard.check(comment(quote));
      expect(res.outcome, res.stderr).toEqual(passed(comment(quote)));
    }
    expect(listCacheFiles(guard.home.xdgCacheHome)).not.toEqual([]);
    expect(existsSync(join(guard.home.homeDir, ".cache", "orca-board"))).toBe(false);
  });

  it("排除清单只跳过清单里的对话；写错（不认识的关键字、没有值）时干净文字也拦，报错不带清单内容", async () => {
    const [claudeSession = ""] = guard.home.sessionIds;
    writeExcludeList(guard.excludeFile, [`session ${claudeSession}`]);
    expect((await guard.check(comment(QUOTE.commitMsg))).outcome).toEqual(passed(comment(QUOTE.commitMsg)));
    expect((await guard.check(comment(QUOTE.fileLine))).outcome).toEqual(blocked("原话"));
    for (const lines of [["workdir /tmp/old-role-worktrees"], ["cwd /tmp/old-role-worktrees", "session"]]) {
      writeExcludeList(guard.excludeFile, lines);
      const res = await guard.check(comment(CLEAN_TEXTS[0]));
      expect(res.outcome, res.stderr).toEqual(blocked("查不了"));
      expect(res.stderr).not.toContain("old-role-worktrees");
    }
  });

  it("XDG_CONFIG_HOME 没设时读 $HOME/.config 下的排除清单：清单里的对话跳过，别的照查", async () => {
    const [claudeSession = ""] = guard.home.sessionIds;
    writeExcludeList(defaultExcludeFileIn(join(guard.home.homeDir, ".config")), [`session ${claudeSession}`]);
    const env = { XDG_CONFIG_HOME: undefined };
    const skipped = await guard.check(comment(QUOTE.commitMsg), { env });
    expect(skipped.outcome, skipped.stderr).toEqual(passed(comment(QUOTE.commitMsg)));
    const kept = await guard.check(comment(QUOTE.fileLine), { env });
    expect(kept.outcome, kept.stderr).toEqual(blocked("原话"));
  });
});

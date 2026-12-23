// 经真替身 `git push` 查交办人原话：只测进程边界——每个位置各拦一次、放行码和环境变量传得进钩子、拦下时远端不变。
// 写法枚举、报错细节和从哪里读对话，在 git-push.owner-quote.integration.test.ts 里直接调检查函数测。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { XDG_CONFIG_HOME_ENV } from "@orca-board/host-runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { defaultExcludeFileIn, writeExcludeList } from "../owner-quote/owner-quote-role-test-fixture.ts";
import {
  CLEAN_TEXTS,
  PASS_ENV,
  QUOTE,
  conversationPathLeaks,
  plantOwnerQuoteHome,
  readPassCode,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { claudeOwnerLine, listCacheFiles } from "../owner-quote/owner-quote-test-fixture.ts";
import { createQuotePushFixture, echoedQuotes, findingsIn, located, type QuotePushFixture } from "./git-push-quote-check-test-fixture.ts";

let fx: QuotePushFixture<OwnerQuoteHome>;

beforeEach(async () => {
  fx = await createQuotePushFixture(plantOwnerQuoteHome);
});

afterEach(async () => {
  await fx.cleanup();
});

interface QuotedPush {
  readonly refs: readonly string[];
  /** 应点名的位置，一条不多一条不少。 */
  readonly findings: readonly string[];
}

const PLACES: readonly { readonly place: string; readonly prepare: () => Promise<QuotedPush> }[] = [
  {
    place: "提交说明（Claude Code 对话里的原话）",
    prepare: async () => {
      const sha = await fx.commitFile("release.md", `${CLEAN_TEXTS[0]}\n`, `整理发布脚本\n\n按要求：${QUOTE.commitMsg}。`);
      return { refs: ["main"], findings: [located.message(sha)] };
    },
  },
  {
    place: "新增的一行（agy 对话里的原话，前后都有干净提交）",
    prepare: async () => {
      await fx.commitFile("settings.md", "# 设置页\n\n- 主题：跟随系统\n- 语言：简体中文\n", "设置页草稿");
      const text = `# 设置页\n\n- 主题：跟随系统\n- 通知：${QUOTE.fileLine}。\n- 语言：简体中文\n`;
      const sha = await fx.commitFile("settings.md", text, "补通知开关");
      await fx.commitFile("b.md", `${CLEAN_TEXTS[2]}\n`, "干净提交");
      return { refs: ["main"], findings: [located.line(sha, "settings.md", 4)] };
    },
  },
  {
    place: "含 NUL 的二进制文件",
    prepare: async () => {
      writeFileSync(join(fx.localRepo, "nul.bin"), Buffer.concat([Buffer.from([0x00, 0x02]), Buffer.from(QUOTE.fileLine, "utf8")]));
      return { refs: ["main"], findings: [located.line(await fx.commitAll("二进制"), "nul.bin", 1)] };
    },
  },
  {
    place: "新增文件的文件名",
    prepare: async () => {
      const name = `${QUOTE.fileLine}.md`;
      return { refs: ["main"], findings: [located.path(await fx.commitFile(name, `${CLEAN_TEXTS[0]}\n`, "补一份说明"), name)] };
    },
  },
  {
    place: "新分支名（带一个新的干净提交）",
    prepare: async () => {
      await fx.gitLocal(["checkout", "-q", "-b", QUOTE.ghFile]);
      await fx.commitFile("feature.md", `${CLEAN_TEXTS[2]}\n`, "补功能说明");
      return { refs: [QUOTE.ghFile], findings: [located.branch(QUOTE.ghFile)] };
    },
  },
  {
    place: "只推名字、没有新提交的新分支名",
    prepare: async () => {
      await fx.gitLocal(["branch", QUOTE.ghBody]);
      return { refs: [QUOTE.ghBody], findings: [located.branch(QUOTE.ghBody)] };
    },
  },
  {
    place: "轻量标签名和附注标签名",
    prepare: async () => {
      await fx.gitLocal(["tag", QUOTE.fileLine]);
      await fx.gitSigned(["tag", "-a", QUOTE.ghFile, "-m", "发布说明：调整了发布脚本的参数顺序"]);
      return { refs: [`refs/tags/${QUOTE.fileLine}`, `refs/tags/${QUOTE.ghFile}`], findings: [located.tag(QUOTE.ghFile), located.tag(QUOTE.fileLine)] };
    },
  },
  {
    place: "附注标签的说明",
    prepare: async () => {
      await fx.gitSigned(["tag", "-a", "v-note", "-m", QUOTE.commitMsg]);
      const sha = (await fx.gitLocal(["rev-parse", "refs/tags/v-note"])).slice(0, 8);
      return { refs: ["refs/tags/v-note"], findings: [expect.stringMatching(new RegExp(`^- 附注标签 ${sha}（.+）的说明$`, "u"))] };
    },
  },
];

it.each(PLACES)("原话在 $place 里：退出码非 0、远端不变，标准错误里只点名那一处，输出里没有原话和对话路径", async ({ prepare }) => {
  const before = await fx.remoteRefs();
  const { refs, findings } = await prepare();
  const res = await fx.pushViaShim(["origin", ...refs]);
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  expect([...findingsIn(res.stderr)].sort()).toEqual([...findings].sort());
  expect([...echoedQuotes(res.output, Object.values(QUOTE)), ...conversationPathLeaks(fx.home, res.output)]).toEqual([]);
});

it("push --force 改写已推历史、新历史带原话：照拦，远端还在原提交，点名那一行，不回显原话", async () => {
  await fx.commitFile("normal.md", `${CLEAN_TEXTS[0]}\n`, "普通提交");
  await fx.pushDirectly(["main"]);
  const before = await fx.remoteRefs();
  await fx.gitLocal(["reset", "-q", "--hard", "HEAD~1"]);
  const sha = await fx.commitFile("forced.md", `${CLEAN_TEXTS[2]}\n${QUOTE.commitMsg}\n`, "改写历史");
  const res = await fx.pushViaShim(["--force", "origin", "main"]);
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  expect(findingsIn(res.stderr)).toEqual([located.line(sha, "forced.md", 2)]);
  expect(echoedQuotes(res.output, Object.values(QUOTE))).toEqual([]);
});

it("仓库配置用 pushurl 把 origin 换到别的仓：原话在 origin 的旁支上、那个仓没有，照拦，那个仓收不到任何引用", async () => {
  const sha = await fx.commitFile("notify.md", `${QUOTE.fileLine}\n`, "通知开关");
  await fx.pushDirectly(["main:refs/heads/draft"]);
  const otherRepo = join(fx.tempDir, "other-public.git");
  await fx.gitLocal(["init", "-q", "--bare", otherRepo]);
  await fx.gitLocal(["config", "--local", "remote.origin.pushurl", otherRepo]);
  for (const refspec of ["main", "main:refs/heads/copy"]) {
    const res = await fx.pushViaShim(["origin", refspec]);
    expect({ exitedZero: res.exitedZero, otherRefs: await fx.gitLocal(["ls-remote", otherRepo]) }, res.output).toEqual({ exitedZero: false, otherRefs: "" });
    expect(findingsIn(res.stderr), refspec).toEqual([located.line(sha, "notify.md", 1)]);
    expect(echoedQuotes(res.output, Object.values(QUOTE))).toEqual([]);
  }
});

it("推 origin 拿到的放行码，用 pushurl 把 origin 换到别的仓以后不认：照拦，那个仓收不到任何引用", async () => {
  const sha = await fx.commitFile("notify.md", `${QUOTE.fileLine}\n`, "通知开关");
  const first = await fx.pushViaShim(["origin", "main:refs/heads/a"]);
  const otherRepo = join(fx.tempDir, "other-public.git");
  await fx.gitLocal(["init", "-q", "--bare", otherRepo]);
  await fx.gitLocal(["config", "--local", "remote.origin.pushurl", otherRepo]);
  const res = await fx.pushViaShim(["origin", "main:refs/heads/a"], { [PASS_ENV]: readPassCode(first.stderr) });
  expect({ exitedZero: res.exitedZero, otherRefs: await fx.gitLocal(["ls-remote", otherRepo]) }, res.output).toEqual({ exitedZero: false, otherRefs: "" });
  expect(findingsIn(res.stderr)).toEqual([located.line(sha, "notify.md", 1)]);
});

// 全程用 HEAD: 写法：git 交给钩子的本地引用名是 HEAD，前后只差目标或提交。
it("HEAD 推到别的分支，放行码只放行同一批提交推到同一个目标：换目标、换提交都照拦，原样重推才过", async () => {
  const before = await fx.remoteRefs();
  const sha = await fx.commitFile("notify.md", `${QUOTE.fileLine}\n`, "通知开关");
  const first = await fx.pushViaShim(["origin", "HEAD:refs/heads/a"]);
  const pass = { [PASS_ENV]: readPassCode(first.stderr) };
  const otherTarget = await fx.pushViaShim(["origin", "HEAD:refs/heads/b"], pass);
  await fx.gitSigned(["commit", "--amend", "-q", "-m", "通知开关（改了说明）"]);
  const otherCommit = await fx.pushViaShim(["origin", "HEAD:refs/heads/a"], pass);
  for (const res of [first, otherTarget, otherCommit]) {
    expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  }
  await fx.gitLocal(["reset", "-q", "--hard", sha]);
  const again = await fx.pushViaShim(["origin", "HEAD:refs/heads/a"], pass);
  expect({ exitedZero: again.exitedZero, remoteRefs: again.remoteRefs }, again.output).toEqual({
    exitedZero: true,
    remoteRefs: { ...before, "refs/heads/a": sha },
  });
});

it.each([
  { kind: "密钥", secret: buildFakeGitHubToken(), rule: "规则 github-pat" },
  { kind: "私人词", secret: "fake-host-alpha-88", rule: "规则 fake-private-host" },
])("放行码不放行 $kind ：同一批里还有它时，带着码照拦，点名那条规则、不回显原值", async ({ secret, rule }) => {
  const before = await fx.remoteRefs();
  await fx.commitFile("mixed.md", `${QUOTE.fileLine}\n部署用 ${secret} 这个\n`, "混合");
  const first = await fx.pushViaShim(["origin", "main"]);
  const again = await fx.pushViaShim(["origin", "main"], { [PASS_ENV]: readPassCode(first.stderr) });
  for (const res of [first, again]) {
    expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
    expect(res.stderr).toContain(rule);
    expect(res.output).not.toContain(secret);
  }
  expect(again.output, "码对得上，原话那一项不该再拦").not.toContain("疑似交办人原话");
});

it("默认位置的排除清单写坏：查不了就不放行，干净提交也拦下，报错里没有清单路径", async () => {
  const xdgConfigHome = join(fx.tempDir, "xdg-config");
  writeExcludeList(defaultExcludeFileIn(xdgConfigHome), ["workdir /tmp/old-role-worktrees"]);
  const before = await fx.remoteRefs();
  await fx.commitFile("notes.md", `${CLEAN_TEXTS[2]}\n`, "补充说明");
  const res = await fx.pushViaShim(["origin", "main"], { [XDG_CONFIG_HOME_ENV]: xdgConfigHome });
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  expect(res.stderr).toContain("不能查就不推");
  expect([xdgConfigHome, "/tmp/old-role-worktrees"].filter((needle) => res.output.includes(needle))).toEqual([]);
});

it("设了 CLAUDE_CONFIG_DIR：替身把它传进钩子，只在那份对话里的和 ~/.claude 里的原话都拦", async () => {
  const quote = "导出的对账单文件名里要带上月份和账户尾号，同一个月重复导出时在后面追加序号而不是直接覆盖";
  const configDir = join(fx.tempDir, "claude-alt");
  const projectDir = join(configDir, "projects", "-tmp-sample-repo");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "3f9a1c7e-5b2d-4e80-9c61-0d4b7a2e8f15.jsonl"), claudeOwnerLine(quote), "utf8");
  const before = await fx.remoteRefs();
  const sha = await fx.commitFile("export.md", `# 导出\n\n- 文件名：${quote}。\n`, `补导出说明\n\n按要求：${QUOTE.commitMsg}。`);
  const res = await fx.pushViaShim(["origin", "main"], { CLAUDE_CONFIG_DIR: configDir });
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({ exitedZero: false, remoteRefs: before });
  expect(findingsIn(res.stderr)).toEqual([located.message(sha), located.line(sha, "export.md", 3)]);
});

it("只引 AI 回话、零星同字的提交，连同名字干净的新分支、轻量标签、附注标签，设了 CLAUDE_CONFIG_DIR 也照样一次推上去；原话库建在 XDG_CACHE_HOME 下", async () => {
  const sha = await fx.commitFile("c.md", `${CLEAN_TEXTS[0]}\n${CLEAN_TEXTS[2]}\n`, CLEAN_TEXTS[1]);
  await fx.gitLocal(["tag", "v1.2.0"]);
  await fx.gitSigned(["tag", "-a", "v1.2.1", "-m", "发布说明：调整了发布脚本的参数顺序"]);
  const annotated = await fx.gitLocal(["rev-parse", "refs/tags/v1.2.1"]);
  const res = await fx.pushViaShim(["origin", "main", "main:refs/heads/feat-clean-names", "refs/tags/v1.2.0", "refs/tags/v1.2.1"], {
    CLAUDE_CONFIG_DIR: join(fx.tempDir, "elsewhere", "claude-home"),
  });
  expect({ exitedZero: res.exitedZero, remoteRefs: res.remoteRefs }, res.output).toEqual({
    exitedZero: true,
    remoteRefs: { "refs/heads/main": sha, "refs/heads/feat-clean-names": sha, "refs/tags/v1.2.0": sha, "refs/tags/v1.2.1": annotated },
  });
  expect(listCacheFiles(fx.home.xdgCacheHome).length).toBeGreaterThan(0);
  expect(existsSync(join(fx.home.homeDir, ".cache"))).toBe(false);
});

it("删除远端分支（--delete）和标签（冒号写法）照常放行，名字是原话也一样", async () => {
  const before = await fx.remoteRefs();
  await fx.pushDirectly([`main:refs/heads/${QUOTE.ghFile}`, "main:refs/heads/old-clean-branch", `main:refs/tags/${QUOTE.ghBody}`]);
  const branches = await fx.pushViaShim(["origin", "--delete", QUOTE.ghFile, "old-clean-branch"]);
  const tag = await fx.pushViaShim(["origin", `:refs/tags/${QUOTE.ghBody}`]);
  expect([branches.exitedZero, tag.exitedZero], `${branches.output}\n${tag.output}`).toEqual([true, true]);
  expect(tag.remoteRefs).toEqual(before);
});

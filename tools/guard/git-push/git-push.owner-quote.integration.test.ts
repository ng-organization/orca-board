// 推送前查交办人原话的判法：在测试进程里起真 git、真 gitleaks，直接调推送钩子用的检查函数，不经替身。
// 拦截文字怎么变成退出码非 0、远端不变，由 git-push.owner-quote.acceptance.e2e.test.ts 经真替身测。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { XDG_CONFIG_HOME_ENV } from "@orca-board/host-runtime";
import { formatPathToken, formatRefToken } from "@orca-board/leak-scan";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { defaultExcludeFileIn, writeExcludeList } from "../owner-quote/owner-quote-role-test-fixture.ts";
import {
  CLEAN_TEXTS,
  DECOY_QUOTE,
  EXPECTED_SELF_CHECK,
  PASS_ENV,
  QUOTE,
  conversationPathLeaks,
  plantOwnerQuoteHome,
  readPassCode,
  selfCheckFixture,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { agyOwnerLine, claudeOwnerLine, listCacheFiles } from "../owner-quote/owner-quote-test-fixture.ts";
import { createQuotePushFixture, echoedQuotes, located, type QuotePushFixture } from "./git-push-quote-check-test-fixture.ts";

const MAIN = "refs/heads/main:refs/heads/main";

let fx: QuotePushFixture<OwnerQuoteHome>;

beforeEach(async () => {
  fx = await createQuotePushFixture(plantOwnerQuoteHome);
});

afterEach(async () => {
  await fx.cleanup();
});

function write(fileName: string, content: string | Buffer): void {
  writeFileSync(join(fx.localRepo, fileName), content);
}

/** 只查原话，不起真 gitleaks；密钥、私人词跟原话碰在一起的几条才真扫。 */
const checkQuotes: typeof fx.checkInProcess = (refspecs, options) => fx.checkInProcess(refspecs, { ...options, fakeGitleaks: true });

async function shortSha(ref: string): Promise<string> {
  return (await fx.gitLocal(["rev-parse", ref])).slice(0, 8);
}

interface QuotedPush {
  readonly refspecs: readonly string[];
  readonly findings: readonly string[];
}

const PLACES: readonly { readonly place: string; readonly prepare: () => Promise<QuotedPush> }[] = [
  {
    place: ".gitattributes 标了 -diff 的文本文件",
    prepare: async () => {
      write(".gitattributes", "*.nodiff -diff\n");
      write("doc.nodiff", `${CLEAN_TEXTS[0]}\n说明：${QUOTE.fileLine}\n`);
      return { refspecs: [MAIN], findings: [located.line(await fx.commitAll("nodiff"), "doc.nodiff", 2)] };
    },
  },
  {
    place: "UTF-16 文件",
    prepare: async () => {
      write("u16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(QUOTE.fileLine, "utf16le")]));
      return { refspecs: [MAIN], findings: [located.line(await fx.commitAll("u16"), "u16.txt", 1)] };
    },
  },
  {
    place: "重命名后所在的目录名",
    prepare: async () => {
      mkdirSync(join(fx.localRepo, QUOTE.commitMsg));
      await fx.gitLocal(["mv", "README.md", `${QUOTE.commitMsg}/README.md`]);
      return { refspecs: [MAIN], findings: [located.path(await fx.commitAll("整理目录结构"), `${QUOTE.commitMsg}/README.md`)] };
    },
  },
  {
    place: "没有新提交的新分支名",
    prepare: async () => {
      await fx.gitLocal(["branch", QUOTE.ghBody]);
      return { refspecs: [`refs/heads/${QUOTE.ghBody}:refs/heads/${QUOTE.ghBody}`], findings: [located.branch(QUOTE.ghBody)] };
    },
  },
  {
    place: "附注标签对象自带的名字（远端名是干净的）",
    prepare: async () => {
      const ref = `refs/tags/${QUOTE.ghFile}`;
      await fx.gitSigned(["tag", "-a", QUOTE.ghFile, "-m", "发布说明"]);
      return { refspecs: [`${ref}:refs/tags/v1`], findings: [`- 附注标签 ${await shortSha(ref)}（${formatRefToken(ref)}）的标签名`] };
    },
  },
  {
    place: "指向 blob 的标签",
    prepare: async () => {
      write("raw.txt", `裸内容：${QUOTE.fileLine}\n`);
      const ref = "refs/tags/v-blob";
      await fx.gitLocal(["tag", "v-blob", await fx.gitLocal(["hash-object", "-w", "raw.txt"])]);
      return { refspecs: [`${ref}:${ref}`], findings: [`- 对象 ${await shortSha(ref)}（${formatRefToken(ref)}） 第 1 行`] };
    },
  },
  {
    place: "指向 tree 的标签（文件内容和文件名）",
    prepare: async () => {
      const ref = "refs/tags/v-tree";
      const named = `${QUOTE.ghFile}.md`;
      write("tree-doc.md", `${QUOTE.ghBody}\n`);
      write(named, `${CLEAN_TEXTS[0]}\n`);
      await fx.commitAll("tree doc");
      await fx.gitLocal(["tag", "v-tree", "HEAD^{tree}"]);
      const at = async (path: string): Promise<string> => `- 对象 ${await shortSha(`HEAD:${path}`)}（${formatRefToken(ref)}）`;
      return {
        refspecs: [`${ref}:${ref}`],
        findings: [`${await at("tree-doc.md")}，文件 tree-doc.md 第 1 行`, `${await at(named)}的文件路径（${formatPathToken(named)}）`],
      };
    },
  },
  {
    place: "合并提交里自己加的内容",
    prepare: async () => {
      await fx.gitLocal(["checkout", "-q", "-b", "side"]);
      await fx.commitFile("a.md", `${CLEAN_TEXTS[0]}\n`, "clean a");
      await fx.gitLocal(["checkout", "-q", "main"]);
      await fx.commitFile("b.md", `${CLEAN_TEXTS[2]}\n`, "clean b");
      await fx.gitSigned(["merge", "-q", "--no-commit", "--no-ff", "side"]);
      write("merged.md", `${QUOTE.fileLine}\n`);
      return { refspecs: [MAIN], findings: [located.line(await fx.commitAll("merge"), "merged.md", 1)] };
    },
  },
  {
    place: "一次推多个分支时靠后的那个",
    prepare: async () => {
      await fx.commitFile("a.md", `${CLEAN_TEXTS[0]}\n`, "clean");
      await fx.gitLocal(["checkout", "-q", "-b", "later", "refs/remotes/origin/main"]);
      const sha = await fx.commitFile("q.md", `${QUOTE.ghFile}\n`, "quote branch");
      return { refspecs: [MAIN, "refs/heads/later:refs/heads/later"], findings: [located.line(sha, "q.md", 1)] };
    },
  },
  {
    place: "强推改写过的历史",
    prepare: async () => {
      await fx.commitFile("normal.md", `${CLEAN_TEXTS[0]}\n`, "normal");
      await fx.pushDirectly(["main"]);
      await fx.gitLocal(["reset", "-q", "--hard", "HEAD~1"]);
      const sha = await fx.commitFile("forced.md", `${QUOTE.commitMsg}\n`, "forced quote");
      return { refspecs: [MAIN], findings: [located.line(sha, "forced.md", 1)] };
    },
  },
];

it("夹具自检：默认位置下的对话挑出 4 句原话、诱饵对话 2 句，参考比对判得对", () => {
  expect(selfCheckFixture(fx.home)).toEqual(EXPECTED_SELF_CHECK);
});

it.each(PLACES)("原话在 $place 里：拦下，只点名那一处，不带原话和对话路径；带着给的放行码重推就放行", async ({ prepare }) => {
  const { refspecs, findings } = await prepare();
  const { failure, findings: actual, printed } = await checkQuotes(refspecs);
  expect([...actual].sort(), printed).toEqual([...findings].sort());
  const env = { [PASS_ENV]: readPassCode(failure ?? "") };
  expect((await checkQuotes(refspecs, { env })).failure).toBeNull();
  expect([...echoedQuotes(printed, Object.values(QUOTE)), ...conversationPathLeaks(fx.home, printed)]).toEqual([]);
});

const TO_A = ["refs/heads/main:refs/heads/a"];
const TO_B = ["refs/heads/main:refs/heads/b"];

it.each([
  { what: "远端名", refspecs: TO_A, change: () => Promise.resolve({ remoteName: "backup" }) },
  { what: "远端网址", refspecs: TO_A, change: () => Promise.resolve({ remoteUrl: `${fx.remoteRepo}-mirror` }) },
  { what: "目标分支名", refspecs: TO_B, change: () => Promise.resolve({}) },
  { what: "一起推的引用", refspecs: [...TO_A, ...TO_B], change: () => Promise.resolve({}) },
  {
    what: "提交",
    refspecs: TO_A,
    change: async () => {
      await fx.gitSigned(["commit", "--amend", "-q", "-m", "通知开关（改了说明）"]);
      return {};
    },
  },
  {
    what: "目标分支在远端的旧提交",
    refspecs: TO_A,
    change: async () => {
      await fx.pushDirectly(["refs/remotes/origin/main:refs/heads/a"]);
      return {};
    },
  },
])("放行码：什么都没换就放行，只换了 $what 就作废，照拦并给新的码", async ({ refspecs, change }) => {
  await fx.commitFile("notify.md", `${QUOTE.fileLine}\n`, "通知开关");
  const code = readPassCode((await checkQuotes(TO_A)).failure ?? "");
  const env = { [PASS_ENV]: code };
  expect((await checkQuotes(TO_A, { env })).failure).toBeNull();
  const changed = await checkQuotes(refspecs, { ...(await change()), env });
  expect(changed.failure).toContain("疑似交办人原话");
  expect(readPassCode(changed.failure ?? "")).not.toBe(code);
});

const SECRET_KINDS = [
  { kind: "密钥", secret: buildFakeGitHubToken(), rule: "规则 github-pat" },
  { kind: "私人词", secret: "fake-host-alpha-88", rule: "规则 fake-private-host" },
];

const commitSecret = (secret: string): Promise<string> => fx.commitFile("only.md", `部署用 ${secret} 这个\n`, "单独");
const commitQuoteToo = (): Promise<string> => fx.commitFile("mixed.md", `${QUOTE.fileLine}\n`, "加上原话");
/** 只查原话时给的放行码；码不看密钥那边的结果，真扫时给的也该是这一个。 */
const quoteOnlyPassCode = async (): Promise<string> => readPassCode((await checkQuotes([MAIN])).failure ?? "");

function reported(failure: string | null, { secret, rule }: { readonly secret: string; readonly rule: string }): unknown {
  return {
    rule: failure?.includes(rule),
    quote: failure?.includes("疑似交办人原话"),
    echoed: failure?.includes(secret),
  };
}

it.each(SECRET_KINDS)("开着原话检查，单独的 $kind 照拦", async (kind) => {
  await commitSecret(kind.secret);
  const { failure } = await fx.checkInProcess([MAIN]);
  expect(reported(failure, kind)).toEqual({ rule: true, quote: false, echoed: false });
});

it.each(SECRET_KINDS)("开着原话检查，$kind 跟原话一起时两样都报、照样给码", async (kind) => {
  await commitSecret(kind.secret);
  await commitQuoteToo();
  const { failure } = await fx.checkInProcess([MAIN]);
  expect(reported(failure, kind)).toEqual({ rule: true, quote: true, echoed: false });
  expect(readPassCode(failure ?? "")).toBe(await quoteOnlyPassCode());
});

it.each(SECRET_KINDS)("开着原话检查，$kind 跟原话一起时，带着码仍被 $kind 拦下", async (kind) => {
  await commitSecret(kind.secret);
  await commitQuoteToo();
  const { failure } = await fx.checkInProcess([MAIN], { env: { [PASS_ENV]: await quoteOnlyPassCode() } });
  expect(reported(failure, kind)).toEqual({ rule: true, quote: false, echoed: false });
});

it.each([
  { what: "对话文件", pick: (file: string) => file },
  { what: "对话目录", pick: (file: string) => dirname(file) },
])("$what 读不了：干净提交也拦下，报错里没有路径", async ({ pick }) => {
  const [claudeFile = ""] = fx.home.conversationFiles;
  chmodSync(pick(claudeFile), 0o000);
  await fx.commitFile("clean.md", `${CLEAN_TEXTS[0]}\n`, "clean");
  const { failure, printed } = await fx.checkInProcess([MAIN]);
  expect(failure).toContain("对话文件或目录无法读取");
  expect(failure).toContain("不能查就不推");
  expect(printed).not.toContain(fx.tempDir);
  expect(conversationPathLeaks(fx.home, printed)).toEqual([]);
});

it("对话根目录不存在：没有可查的对话，照常放行", async () => {
  await fx.commitFile("clean.md", `${CLEAN_TEXTS[0]}\n`, "clean");
  const at = (name: string): string => join(fx.tempDir, "nothing-here", name);
  const env = { HOME: at("home"), XDG_DATA_HOME: at("data"), XDG_CACHE_HOME: at("cache") };
  expect((await fx.checkInProcess([MAIN], { env })).failure).toBeNull();
});

it("只读默认位置：别处诱饵对话里的话放行；缓存建在 XDG_CACHE_HOME 下，不往 HOME 里写", async () => {
  await fx.commitFile("decoy.md", `${DECOY_QUOTE.outsideTree}\n${DECOY_QUOTE.ignoredXdgData}\n`, "诱饵");
  expect((await fx.checkInProcess([MAIN])).failure).toBeNull();
  expect(listCacheFiles(fx.home.xdgCacheHome).length).toBeGreaterThan(0);
  expect(existsSync(join(fx.home.homeDir, ".cache"))).toBe(false);
});

it("设了 CLAUDE_CONFIG_DIR：那里的和 ~/.claude 里的原话都拦，只引 AI 回话、零星同字的照常放行", async () => {
  const other = DECOY_QUOTE.outsideTree;
  const env = { CLAUDE_CONFIG_DIR: join(fx.tempDir, "elsewhere", "claude-home") };
  await fx.commitFile("clean.md", `${CLEAN_TEXTS.join("\n")}\n`, CLEAN_TEXTS[1]);
  expect((await checkQuotes([MAIN], { env })).failure).toBeNull();
  const sha = await fx.commitFile("quotes.md", `${QUOTE.commitMsg}\n${other}\n`, "两处原话");
  expect((await checkQuotes([MAIN], { env })).findings).toEqual([1, 2].map((line) => located.line(sha, "quotes.md", line)));
});

it("只查这次新推出去的提交：原话进过远端又删掉，之后推干净提交不翻旧账；重新写回去才拦", async () => {
  await fx.commitFile("history.md", `${QUOTE.fileLine}\n`, "旧记录");
  await fx.commitFile("history.md", `${CLEAN_TEXTS[0]}\n`, "删掉旧记录");
  await fx.pushDirectly(["main"]);
  await fx.commitFile("next.md", `${CLEAN_TEXTS[2]}\n`, "追加干净记录");
  expect((await checkQuotes([MAIN])).failure).toBeNull();
  const sha = await fx.commitFile("history.md", `${QUOTE.fileLine}\n`, "又写回去");
  expect((await checkQuotes([MAIN])).findings).toEqual([located.line(sha, "history.md", 1)]);
});

it("排除清单写对时只跳过清单里那份对话，别的照查", async () => {
  const xdgConfigHome = join(fx.tempDir, "xdg-config");
  const [claudeSession = ""] = fx.home.sessionIds;
  writeExcludeList(defaultExcludeFileIn(xdgConfigHome), [`session ${claudeSession}`]);
  const sha = await fx.commitFile("quotes.md", `${QUOTE.commitMsg}\n${QUOTE.fileLine}\n`, "两份对话的原话");
  const checked = await fx.checkInProcess([MAIN], { env: { [XDG_CONFIG_HOME_ENV]: xdgConfigHome } });
  expect(checked.findings).toEqual([located.line(sha, "quotes.md", 2)]);
});

it.each([
  { name: "不认识的关键字", lines: ["workdir /tmp/old-role-worktrees"] },
  { name: "只有关键字没有值", lines: ["cwd /tmp/old-role-worktrees", "session"] },
])("排除清单写坏（$name）：干净提交也拦下，报错里没有清单路径和内容", async ({ lines }) => {
  const xdgConfigHome = join(fx.tempDir, "xdg-config");
  writeExcludeList(defaultExcludeFileIn(xdgConfigHome), lines);
  await fx.commitFile("notes.md", `${CLEAN_TEXTS[2]}\n`, "补充说明");
  const { failure, printed } = await fx.checkInProcess([MAIN], { env: { [XDG_CONFIG_HOME_ENV]: xdgConfigHome } });
  expect(failure).toContain("排除清单格式有误");
  expect(failure).toContain("不能查就不推");
  expect([fx.tempDir, "/tmp/old-role-worktrees"].filter((needle) => printed.includes(needle))).toEqual([]);
});

it("hc 外壳转来的句子放行，同一份对话里交办人自己打的照拦；去掉外壳就都拦", async () => {
  const [claudeFile = "", agyFile = ""] = fx.home.conversationFiles;
  const plant = (claudeRelayed: string, agyRelayed: string): void => {
    writeFileSync(claudeFile, claudeOwnerLine(claudeRelayed) + claudeOwnerLine(QUOTE.ghBody));
    writeFileSync(agyFile, agyOwnerLine(agyRelayed) + agyOwnerLine(QUOTE.ghFile));
  };
  const lines = [QUOTE.commitMsg, QUOTE.fileLine, QUOTE.ghBody, QUOTE.ghFile];
  const sha = await fx.commitFile("quotes.md", `${lines.join("\n")}\n`, `转述\n\n${QUOTE.commitMsg}`);
  const at = (line: number): string => located.line(sha, "quotes.md", line);

  plant(
    `<hc from="t3 lead" reach="hc send t3 when done or stuck">\n${QUOTE.commitMsg}\n</hc>`,
    `\n<hc from="t5 lead-demo">${QUOTE.fileLine}</hc>\n`,
  );
  expect((await checkQuotes([MAIN])).findings).toEqual([at(3), at(4)]);
  plant(QUOTE.commitMsg, QUOTE.fileLine);
  const env = { XDG_CACHE_HOME: join(fx.tempDir, "fresh-cache") };
  expect((await checkQuotes([MAIN], { env })).findings).toEqual([located.message(sha), at(1), at(2), at(3), at(4)]);
});

it.each(["refs/tags/v1.2.1", "refs/tags/v1.2.0"])("名字和说明都干净的附注标签、轻量标签，单独推都放行：%s", async (ref) => {
  await fx.gitSigned(["tag", "-a", "v1.2.1", "-m", "发布说明：调整了发布脚本的参数顺序"]);
  await fx.gitLocal(["tag", "v1.2.0"]);
  expect((await fx.checkInProcess([`${ref}:${ref}`])).failure).toBeNull();
});

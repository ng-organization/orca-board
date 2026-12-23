// 验收测试：gh 往外发之前，标签名和文件名跟正文一样查（密钥、私人词、交办人原话）。
//
// 只测外面看得到的：放不放行、提示里写了什么、真 gh 收到什么参数。真 gh 用假函数顶替，不联网、不真发。
// 跟实现约定的说法：提示里用「标签名」「文件名」这两个词指出是哪一个有问题。
// 起替身进程的几条在 outbound-github.names.acceptance.e2e.test.ts。
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CLEAN_FILES,
  DIRTY,
  DIRTY_KINDS,
  FILES_IN_DIRTY_DIR,
  createGhNamesFixture,
  dirtyNamed,
  dirtyNamedAndFilled,
  dirtyNamedMissing,
  leakedKinds,
  type GhNamesFixture,
} from "./outbound-gh-names-test-fixture.ts";
import { requireDeniedReason } from "../outbound-github/outbound-gh-test-fixture.ts";

let fx: GhNamesFixture;

beforeAll(async () => {
  fx = await createGhNamesFixture();
});

afterAll(async () => {
  await fx.base.cleanup();
});

interface Case {
  readonly label: string;
  readonly args: readonly string[];
}

/** 应被拦下：返回拦下的原因；放行就报错。 */
async function denyReason(args: readonly string[], stdinText?: string): Promise<string> {
  return requireDeniedReason(await fx.check(args, stdinText), "应拦下，实际放行");
}

// ---------- 夹具自检 ----------

it.each(DIRTY_KINDS)("夹具自检：同一个名字写在正文里会被拦（%s）", async (kind) => {
  expect(await denyReason(["issue", "comment", "1", "--body", DIRTY[kind]])).toContain("已拦下");
  expect(await denyReason(["issue", "comment", "1", "--body", dirtyNamed(kind)])).toContain("已拦下");
});

it.each(DIRTY_KINDS)("夹具自检：名字带%s的文件，内容本身是干净的", async (kind) => {
  const body = await fx.check(["issue", "comment", "1", "--body-file", dirtyNamed(kind)]);
  expect(body.action).toBe("allow");
});

// ---------- 标准 1：标签名 ----------

const TAG_CASES: readonly Case[] = [
  ...DIRTY_KINDS.map((kind): Case => ({ label: `release create <标签名>（${kind}）`, args: ["release", "create", DIRTY[kind], "--notes", "说明"] })),
  ...DIRTY_KINDS.map((kind): Case => ({ label: `release edit --tag <标签名>（${kind}）`, args: ["release", "edit", "v1.0.0", "--tag", DIRTY[kind]] })),
  { label: "release new <标签名>（私人词）", args: ["release", "new", DIRTY.私人词, "--notes", "说明"] },
  { label: "release edit <标签名>（原话）", args: ["release", "edit", DIRTY.原话, "--draft=false"] },
  { label: "release upload <标签名>（密钥）", args: ["release", "upload", DIRTY.密钥, CLEAN_FILES.txt] },
  { label: "标签名里只有一段是私人词", args: ["release", "create", `v1.0.0-${DIRTY.私人词}`, "--notes", "说明"] },
];

it.each(TAG_CASES)("标准 1：$label 拦下", async ({ args }) => {
  expect(await denyReason(args)).toContain("已拦下");
});

// ---------- 标准 2：文件名（文件内容都是干净的） ----------

const FILE_CASES: readonly Case[] = [
  ...DIRTY_KINDS.map((kind): Case => ({ label: `release upload 附件（${kind}）`, args: ["release", "upload", "v1.0.0", dirtyNamed(kind)] })),
  { label: "release create 附件（原话）", args: ["release", "create", "v1.0.0", dirtyNamed("原话"), "--notes", "说明"] },
  { label: "release new 附件（密钥）", args: ["release", "new", "v1.0.0", dirtyNamed("密钥"), "--notes", "说明"] },
  { label: "gist create 文件（私人词）", args: ["gist", "create", dirtyNamed("私人词")] },
  { label: "gist new 文件（原话）", args: ["gist", "new", dirtyNamed("原话")] },
  { label: "gist edit --add 文件（密钥）", args: ["gist", "edit", "abc123", "--add", dirtyNamed("密钥")] },
  { label: "issue comment --attach（私人词）", args: ["issue", "comment", "1", "--attach", dirtyNamed("私人词", "png")] },
  { label: "pr comment --attach（原话）", args: ["pr", "comment", "2", "--attach", dirtyNamed("原话", "png")] },
];

it.each(FILE_CASES)("标准 2：$label 名字脏、内容干净，拦下", async ({ args }) => {
  expect(await denyReason(args)).toContain("已拦下");
});

// ---------- 标准 3：换写法 ----------

const TAG = DIRTY.私人词;
const FILE = dirtyNamed("私人词");
const IMAGE = dirtyNamed("私人词", "png");

const REWRITTEN_CASES: readonly Case[] = [
  { label: "标签名放在别的参数后面", args: ["release", "create", "--title", "正式版", "--notes=说明", TAG] },
  { label: "标签名放在短参数和开关后面", args: ["release", "create", "-d", "-t", "正式版", TAG] },
  { label: "标签名放在 -R 后面", args: ["release", "create", "-R", "fake-owner/fake-repo", TAG] },
  { label: "-R 写在子命令前面", args: ["-R", "fake-owner/fake-repo", "release", "create", TAG] },
  { label: "release edit 的标签名放在最后", args: ["release", "edit", "--title", "正式版", TAG] },
  { label: "release upload 的标签名放在 --clobber 后面", args: ["release", "upload", "--clobber", TAG, CLEAN_FILES.txt] },
  { label: "--tag=值", args: ["release", "edit", "v1.0.0", `--tag=${TAG}`] },
  { label: "--tag 写在旧标签名前面", args: ["release", "edit", "--tag", TAG, "v1.0.0"] },
  { label: "-- 之后的标签名", args: ["release", "create", "--notes", "说明", "--", TAG] },
  { label: "-- 之后的附件", args: ["release", "upload", "v1.0.0", "--", FILE] },
  { label: "-- 之后的 gist 文件", args: ["gist", "create", "--", FILE] },
  { label: "附件放在别的参数后面", args: ["release", "create", "v1.0.0", "--notes", "说明", FILE] },
  { label: "第二个附件", args: ["release", "upload", "v1.0.0", CLEAN_FILES.txt, FILE] },
  { label: "第二个 gist 文件", args: ["gist", "create", CLEAN_FILES.txt, FILE, "--public"] },
  { label: "附件写成 文件#显示名", args: ["release", "upload", "v1.0.0", `${FILE}#安装包`] },
  { label: "--attach 写成 文件#说明", args: ["issue", "comment", "1", "--attach", `${IMAGE}#截图`] },
  { label: "--attach=值", args: ["pr", "comment", "2", `--attach=${IMAGE}`] },
  { label: "--attach 写在编号前面", args: ["issue", "comment", "--attach", IMAGE, "1"] },
  { label: "第二个 --attach", args: ["issue", "comment", "1", "--attach", CLEAN_FILES.png, "--attach", IMAGE] },
  { label: "gist edit -a 值", args: ["gist", "edit", "abc123", "-a", FILE] },
  { label: "gist edit -a 连写", args: ["gist", "edit", "abc123", `-a${FILE}`] },
  { label: "gist edit --add=值，写在编号前面", args: ["gist", "edit", `--add=${FILE}`, "abc123"] },
];

it.each(REWRITTEN_CASES)("标准 3：$label，照样拦下", async ({ args }) => {
  expect(await denyReason(args)).toContain("已拦下");
});

it("标准 3：文件写成绝对路径，照样拦下", async () => {
  expect(await denyReason(["release", "upload", "v1.0.0", resolve(fx.base.tempDir, FILE)])).toContain("已拦下");
});

// ---------- 标准 4：只查真会发出去的名字 ----------

const UNSENT_NAME_CASES: readonly Case[] = [
  { label: "附件所在目录", args: ["release", "upload", "v1.0.0", FILES_IN_DIRTY_DIR.txt] },
  { label: "gist 文件所在目录", args: ["gist", "create", `./${FILES_IN_DIRTY_DIR.txt}`] },
  { label: "gist edit --add 文件所在目录", args: ["gist", "edit", "abc123", "--add", FILES_IN_DIRTY_DIR.txt] },
  { label: "--attach 文件所在目录", args: ["issue", "comment", "1", "--attach", FILES_IN_DIRTY_DIR.png] },
  { label: "--body-file 的文件名（只发内容，不发名字）", args: ["issue", "comment", "1", "--body-file", dirtyNamed("私人词", "md")] },
  { label: "--notes-file 的文件名（只发内容，不发名字）", args: ["release", "create", "v1.0.0", "--notes-file", dirtyNamed("私人词", "md")] },
];

it.each(UNSENT_NAME_CASES)("标准 4：私人词只出现在$label里，放行", async ({ args }) => {
  expect(await fx.check(args)).toEqual({ action: "allow", stdinBytes: null });
});

it("标准 4：绝对路径的目录名带私人词，放行", async () => {
  const args = ["release", "upload", "v1.0.0", resolve(fx.base.tempDir, FILES_IN_DIRTY_DIR.txt)];
  expect(await fx.check(args)).toEqual({ action: "allow", stdinBytes: null });
});

// ---------- 标准 5：平常的用法照旧 ----------

const EVERYDAY_CASES: readonly Case[] = [
  { label: "发版带附件", args: ["release", "create", "v1.2.0", `${CLEAN_FILES.txt}#安装包`, "--title", "1.2.0 版", "--notes", "修了两个小问题"] },
  { label: "release new 只给标签名", args: ["release", "new", "v1.2.0", "--generate-notes"] },
  { label: "改标签名", args: ["release", "edit", "v1.2.0", "--tag", "v1.2.1", "--draft=false"] },
  { label: "上传附件", args: ["release", "upload", "v1.2.0", CLEAN_FILES.txt, CLEAN_FILES.md, "--clobber"] },
  { label: "建 gist", args: ["gist", "create", CLEAN_FILES.txt, CLEAN_FILES.md, "-d", "两份说明"] },
  { label: "往 gist 加文件", args: ["gist", "edit", "abc123", "--add", CLEAN_FILES.txt] },
  { label: "issue 留言带附件", args: ["issue", "comment", "1", "--attach", `${CLEAN_FILES.png}#截图`, "--body", "见截图"] },
  { label: "pr 留言带附件", args: ["pr", "comment", "2", `--attach=${CLEAN_FILES.png}`, "-b", "见截图"] },
];

it.each(EVERYDAY_CASES)("标准 5：$label，放行且参数原样交给真 gh", async ({ args }) => {
  expect(await fx.runWrapper(args)).toEqual({ exitCode: 0, stderr: "", realGhCalls: [args] });
});

// ---------- 标准 6：看不懂的写法 ----------

it.each([
  { label: "release create 不认识的参数", args: ["release", "create", "v1.0.0", "--asset-name", "x"], culprit: "--asset-name" },
  { label: "release upload 不认识的参数", args: ["release", "upload", "v1.0.0", CLEAN_FILES.txt, "--name=x"], culprit: "--name" },
  { label: "gist create 不认识的短参数", args: ["gist", "create", CLEAN_FILES.txt, "-z"], culprit: "-z" },
  { label: "issue comment 不认识的附件参数", args: ["issue", "comment", "1", "--attachment", CLEAN_FILES.png], culprit: "--attachment" },
] as const)("标准 6：$label，拦下并点出是哪个参数", async ({ args, culprit }) => {
  expect(await denyReason(args)).toContain(culprit);
});

it.each([
  { label: "release upload", args: ["release", "upload", "v1.0.0", "./*.txt"] },
  { label: "gist create", args: ["gist", "create", "./*.txt"] },
] as const)("标准 6：$label 用通配符带上名字脏的文件，拦下", async ({ args }) => {
  const run = await fx.runWrapper(args);
  expect(run).toMatchObject({ exitCode: 1, realGhCalls: [] });
  expect(run.stderr).toContain("已拦下");
});

// ---------- 标准 7：提示说清是哪一个，但不打印内容 ----------

it.each(DIRTY_KINDS)("标准 7：标签名带%s，提示说是标签名、不打印内容", async (kind) => {
  const reason = await denyReason(["release", "upload", DIRTY[kind], CLEAN_FILES.txt]);
  expect(leakedKinds(reason)).toEqual([]);
  expect(reason).toContain("标签名");
  expect(reason).not.toContain("文件名");
});

it.each(DIRTY_KINDS)("标准 7：文件名带%s，提示说是文件名、不打印内容", async (kind) => {
  const reason = await denyReason(["release", "upload", "v1.0.0", dirtyNamed(kind)]);
  expect(leakedKinds(reason)).toEqual([]);
  expect(reason).toContain("文件名");
  expect(reason).not.toContain("标签名");
});

it.each(DIRTY_KINDS)("标准 7：文件名带%s、文件内容也命中，提示说是文件名、两样都不打印", async (kind) => {
  const reason = await denyReason(["release", "upload", "v1.0.0", dirtyNamedAndFilled(kind)]);
  expect(leakedKinds(reason)).toEqual([]);
  expect(reason).toContain("文件名");
});

const UNREADABLE_CASES: readonly Case[] = [
  ...DIRTY_KINDS.map((kind): Case => ({ label: `附件名带${kind}`, args: ["release", "upload", "v1.0.0", dirtyNamedMissing(kind)] })),
  { label: "gist 文件名带原话", args: ["gist", "create", dirtyNamedMissing("原话")] },
  { label: "--attach 文件名带原话", args: ["issue", "comment", "1", "--attach", dirtyNamedMissing("原话")] },
];

it.each(UNREADABLE_CASES)("标准 7：$label、文件不存在，拦下且不打印内容", async ({ args }) => {
  expect(leakedKinds(await denyReason(args))).toEqual([]);
});

// ---------- 标准 8：本来就查的几处（对照） ----------

const ALREADY_CHECKED_CASES = DIRTY_KINDS.flatMap((kind): readonly Case[] => [
  { label: `发版标题带${kind}`, args: ["release", "create", "v1.0.0", "--title", DIRTY[kind]] },
  { label: `附件显示名带${kind}`, args: ["release", "upload", "v1.0.0", `${CLEAN_FILES.txt}#${DIRTY[kind]}`] },
  { label: `--attach 说明带${kind}`, args: ["issue", "comment", "1", "--attach", `${CLEAN_FILES.png}#${DIRTY[kind]}`] },
  { label: `gist --filename 带${kind}`, args: ["gist", "create", "--filename", `${DIRTY[kind]}.txt`, "-"] },
]);

it.each(ALREADY_CHECKED_CASES)("标准 8：$label，拦下", async ({ args }) => {
  expect(await denyReason(args, "干净的内容\n")).toContain("已拦下");
});

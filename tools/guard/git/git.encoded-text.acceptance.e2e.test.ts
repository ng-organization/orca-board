// 提交说明、标签说明按原文查：不管仓库的 i18n.logOutputEncoding 怎么设，提交和标签自己带了编码标记就按标记解。
//
// 前半问取内容的函数（两条路读出来的都得是原文），后半问两条检查放不放行。对象都用真 git 写进临时仓库。
import { afterEach, beforeEach, expect, it } from "vitest";
import { extractGitRangeContent, extractPrePushAddedTexts, extractPrePushFiles } from "@orca-board/leak-scan";
import {
  ALL_KINDS,
  BLOCKED,
  CLEAN_TEXT,
  PRIVATE_KIND,
  QUOTE_KIND,
  commitUpdate,
  createCheckRepo,
  gbk,
  gitIn,
  latin1,
  summarize,
  tagUpdate,
  utf8,
  writeCommit,
  writeTag,
  type CheckRepo,
  type CommitSpec,
  type Encoder,
} from "./git-encoded-test-fixture.ts";

interface Variant {
  readonly label: string;
  readonly logOutput?: string;
  readonly marker?: string;
  readonly encode: Encoder;
}

const VARIANTS: readonly Variant[] = [
  { label: "什么都没设", encode: utf8 },
  { label: "logOutputEncoding=GBK", logOutput: "GBK", encode: utf8 },
  { label: "logOutputEncoding=UTF-16LE", logOutput: "UTF-16LE", encode: utf8 },
  { label: "自带 GBK 标记", marker: "GBK", encode: gbk },
  { label: "自带 GBK 标记，logOutputEncoding=GBK", logOutput: "GBK", marker: "GBK", encode: gbk },
  { label: "自带 GBK 标记，logOutputEncoding=UTF-16LE", logOutput: "UTF-16LE", marker: "GBK", encode: gbk },
];

const AUTHOR = { name: "编造甲", email: "author@example.invalid" };
const COMMITTER = { name: "编造乙", email: "committer@example.invalid" };
const MESSAGE = `${CLEAN_TEXT}\n\n第二段也要原样读出来`;

let repo: CheckRepo;

beforeEach(async () => {
  repo = await createCheckRepo();
});

afterEach(() => {
  repo.cleanup();
});

function applyLogOutput(variant: Variant): void {
  if (variant.logOutput !== undefined) gitIn(repo, ["config", "i18n.logOutputEncoding", variant.logOutput]);
}

function objectSpec(variant: Variant): Pick<CommitSpec, "marker" | "encode"> {
  return { encode: variant.encode, ...(variant.marker !== undefined ? { marker: variant.marker } : {}) };
}

function gitContext(): { readonly gitBin: string; readonly cwd: string; readonly env: CheckRepo["env"] } {
  return { gitBin: repo.gitBin, cwd: repo.dir, env: repo.env };
}

it.each(VARIANTS)("标准 1、2：$label，查原话那条路读到的提交说明是原文", async (variant) => {
  applyLogOutput(variant);
  const sha = writeCommit(repo, { message: MESSAGE, ...objectSpec(variant) });
  const res = await extractPrePushAddedTexts({ updates: [commitUpdate(repo, sha)], ...gitContext() });
  expect(res.ok ? res.commits.map((c) => c.message.trimEnd()) : res.message).toEqual([MESSAGE]);
});

it.each(VARIANTS)("标准 1、2、4：$label，查密钥和私人词那条路读到的说明、作者、提交者是原文", async (variant) => {
  applyLogOutput(variant);
  const sha = writeCommit(repo, { message: MESSAGE, author: AUTHOR, committer: COMMITTER, ...objectSpec(variant) });
  const res = await extractGitRangeContent({ revArgs: [`${repo.baseSha}..${sha}`], ...gitContext() });
  expect(
    res.ok
      ? res.commits.map((c) => ({
          author: { name: c.authorName, email: c.authorEmail },
          committer: { name: c.committerName, email: c.committerEmail },
          message: c.message.trimEnd(),
          parents: c.parents,
        }))
      : res.message,
  ).toEqual([{ author: AUTHOR, committer: COMMITTER, message: MESSAGE, parents: [repo.baseSha] }]);
});

it.each(VARIANTS)("标准 5：$label，两条路读到的附注标签说明都是原文，打标签的人也在", async (variant) => {
  applyLogOutput(variant);
  const update = tagUpdate(writeTag(repo, { message: MESSAGE, tagger: AUTHOR, ...objectSpec(variant) }));
  const added = await extractPrePushAddedTexts({ updates: [update], ...gitContext() });
  expect(added.ok ? added.tags.map((t) => t.message.trimEnd()) : added.message).toEqual([MESSAGE]);

  const files = await extractPrePushFiles({ updates: [update], ...gitContext() });
  const lines = files.ok ? files.files.flatMap((f) => f.lines.map((l) => l.text)) : [files.message];
  const missing = [AUTHOR.name, AUTHOR.email, ...MESSAGE.split("\n")].filter((part) => !lines.some((l) => l.includes(part)));
  expect(missing).toEqual([]);
});

const KIND_CASES = VARIANTS.flatMap((variant) => ALL_KINDS.map((kind) => ({ variant, kind, name: variant.label, leak: kind.label })));

it.each(KIND_CASES)("标准 1、2：$name，提交说明里的$leak 被拦，点到提交、不带出内容", async ({ variant, kind }) => {
  applyLogOutput(variant);
  const sha = writeCommit(repo, { message: `${CLEAN_TEXT}\n\n${kind.text}`, ...objectSpec(variant) });
  const output = await repo.check(kind.path, commitUpdate(repo, sha));
  expect(summarize(output, sha, kind.text), output ?? "放行了").toEqual(BLOCKED);
});

it.each(KIND_CASES)("标准 5：$name，附注标签说明里的$leak 被拦，点到标签、不带出内容", async ({ variant, kind }) => {
  applyLogOutput(variant);
  const sha = writeTag(repo, { message: `${CLEAN_TEXT}\n\n${kind.text}`, ...objectSpec(variant) });
  const output = await repo.check(kind.path, tagUpdate(sha));
  expect(summarize(output, sha, kind.text), output ?? "放行了").toEqual(BLOCKED);
});

it.each([QUOTE_KIND, PRIVATE_KIND])("标准 2：仓库设 i18n.commitEncoding=GBK 后用 git commit 提交，说明里的$label 被拦", async (kind) => {
  gitIn(repo, ["config", "i18n.commitEncoding", "GBK"]);
  gitIn(repo, ["config", "i18n.logOutputEncoding", "GBK"]);
  gitIn(
    repo,
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-F", "-"],
    gbk(`${CLEAN_TEXT}\n\n${kind.text}\n`),
  );
  expect(gitIn(repo, ["cat-file", "commit", "HEAD"])).toContain("\nencoding GBK\n");
  const sha = gitIn(repo, ["rev-parse", "HEAD"]);
  const output = await repo.check(kind.path, commitUpdate(repo, sha));
  expect(summarize(output, sha, kind.text), output ?? "放行了").toEqual(BLOCKED);
});

const CLEAN_COMMITS: readonly { readonly label: string; readonly logOutput?: string; readonly spec: CommitSpec }[] = [
  { label: "没有标记的中文说明和中文名字", spec: { message: MESSAGE, author: AUTHOR, committer: COMMITTER } },
  { label: "写明 UTF-8 标记", spec: { message: MESSAGE, marker: "UTF-8" } },
  { label: "GBK 标记配 GBK 字节", spec: { message: MESSAGE, author: AUTHOR, marker: "GBK", encode: gbk } },
  { label: "小写的 gbk 标记", spec: { message: MESSAGE, marker: "gbk", encode: gbk } },
  { label: "ISO-8859-1 标记配西文字节", spec: { message: "Mise à jour du café", marker: "ISO-8859-1", encode: latin1 } },
  { label: "说明是空的", spec: { message: "" } },
  { label: "说明正文里写着一行编码标记", spec: { message: `${CLEAN_TEXT}\n\nencoding x-no-such-charset` } },
  { label: "提交头里带多行签名", spec: { extraHeader: "gpgsig -----BEGIN FAKE-----\n \n encoding x-no-such-charset\n -----END FAKE-----" } },
  { label: "仓库设 logOutputEncoding=UTF-16LE", logOutput: "UTF-16LE", spec: { message: MESSAGE, author: AUTHOR } },
];

it.each(CLEAN_COMMITS)("标准 7：干净的提交照旧放行：$label", async ({ logOutput, spec }) => {
  if (logOutput !== undefined) gitIn(repo, ["config", "i18n.logOutputEncoding", logOutput]);
  const update = commitUpdate(repo, writeCommit(repo, spec));
  expect({ quotes: await repo.check("quotes", update), leaks: await repo.check("leaks", update) }).toEqual({ quotes: null, leaks: null });
});

it.each(VARIANTS)("标准 7：干净的附注标签照旧放行：$label", async (variant) => {
  applyLogOutput(variant);
  const update = tagUpdate(writeTag(repo, { message: MESSAGE, tagger: AUTHOR, ...objectSpec(variant) }));
  expect({ quotes: await repo.check("quotes", update), leaks: await repo.check("leaks", update) }).toEqual({ quotes: null, leaks: null });
});

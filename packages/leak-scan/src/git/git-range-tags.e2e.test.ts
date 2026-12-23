import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { extractGitRangeContent, extractPrePushAddedTexts, resolveNonShimGitBinary } from "../index.ts";

const TEXT = "编造的一句说明文字";
const SHOWN = { quotes: true, leaks: true };
/** 字节数是双数，照 GBK 也解得通，只是解成乱码。 */
const UTF8_NAME = "虚构人名";
const CLEAN = "Test <test@example.invalid>";
const GBK_ZHONGWEN = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
/** UTF-8 的字节被当成西文读过、又存成 UTF-8 一遍。 */
const GARBLED = Buffer.from(TEXT, "utf8").toString("latin1");

const gitBin = resolveNonShimGitBinary("git", process.env);
let cwd: string;
let env: Record<string, string | undefined>;
let base: string;

function git(args: readonly string[], input: string | Buffer = ""): string {
  return execFileSync(gitBin, args, { cwd, env, input, stdio: ["pipe", "pipe", "pipe"] }).toString("utf8").trim();
}

function writeCommit(params: {
  readonly message: string | Buffer;
  readonly parent?: string;
  readonly author?: string;
  readonly marker?: string;
}): string {
  const header = [
    `tree ${git(["mktree"])}`,
    ...(params.parent !== undefined ? [`parent ${params.parent}`] : []),
    `author ${params.author ?? CLEAN} 1700000000 +0000`,
    `committer ${CLEAN} 1700000000 +0000`,
    ...(params.marker !== undefined ? [`encoding ${params.marker}`] : []),
    "",
    "",
  ].join("\n");
  return git(["hash-object", "-t", "commit", "-w", "--stdin"], Buffer.concat([Buffer.from(header), Buffer.from(params.message)]));
}

/** 两条路各自拿去查的全部文字。 */
async function readBothPaths(sha: string): Promise<{ readonly quotes: string; readonly leaks: string }> {
  const update = { localRef: "refs/heads/main", localSha: sha, remoteRef: "refs/heads/main", remoteSha: base };
  const added = await extractPrePushAddedTexts({ updates: [update], gitBin, cwd, env });
  const range = await extractGitRangeContent({ revArgs: [`${base}..${sha}`], gitBin, cwd, env });
  return {
    quotes: added.ok ? added.commits.flatMap((c) => [c.message, ...(c.otherMessages ?? []), ...(c.people ?? [])]).join("\n") : added.message,
    leaks: range.ok ? range.virtualFiles.flatMap((f) => f.lines.map((l) => l.text)).join("\n") : range.message,
  };
}

async function findInBothPaths(sha: string, text: string): Promise<typeof SHOWN> {
  const { quotes, leaks } = await readBothPaths(sha);
  return { quotes: quotes.includes(text), leaks: leaks.includes(text) };
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "orca-range-tags-"));
  env = { PATH: process.env["PATH"], HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  git(["init", "-q", "-b", "main"]);
  base = writeCommit({ message: "init" });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

it.each(["i18n.logOutputEncoding", "i18n.commitEncoding"])("仓库设了 %s：git log 会把乱码还原成原文的，两条路都查得到原文", async (key) => {
  git(["config", key, "ISO-8859-1"]);
  expect(await findInBothPaths(writeCommit({ parent: base, message: GARBLED }), TEXT)).toEqual(SHOWN);
});

it("名字转不成那种编码、说明转得成：查原话那条路照样看到转过的说明", async () => {
  git(["config", "i18n.logOutputEncoding", "ISO-8859-1"]);
  const sha = writeCommit({ parent: base, message: GARBLED, author: "编造甲 <a@example.invalid>" });
  expect((await readBothPaths(sha)).quotes).toContain(TEXT);
});

it.each(["GBK", "ISO-8859-1"])("标记 %s、作者名其实是 UTF-8：两条路都查得到名字", async (marker) => {
  const sha = writeCommit({ parent: base, message: "clean", author: `${UTF8_NAME} <a@example.invalid>`, marker });
  expect(await findInBothPaths(sha, UTF8_NAME)).toEqual(SHOWN);
});

it("标记 ISO-8859-1、说明其实是 GBK：两条路都查得到", async () => {
  const sha = writeCommit({ parent: base, message: GBK_ZHONGWEN, marker: "ISO-8859-1" });
  expect(await findInBothPaths(sha, "中文")).toEqual(SHOWN);
});

it("标记 US-ASCII、说明不是英文：两条路都说解不出来是哪个提交", async () => {
  const sha = writeCommit({ parent: base, message: GBK_ZHONGWEN, marker: "US-ASCII" });
  expect(await findInBothPaths(sha, `commit ${sha.slice(0, 8)}: its bytes do not match`)).toEqual(SHOWN);
});

it("说明里贴着「commit <提交号>」、说明是空的：提交一个不多一个不少，内容不串", async () => {
  const pasted = writeCommit({ parent: base, message: `first\ncommit ${"1".repeat(40)}\n\n  缩进\n` });
  const empty = writeCommit({ parent: pasted, message: "" });
  const last = writeCommit({ parent: empty, message: "last" });
  const res = await extractGitRangeContent({ revArgs: [`${base}..${last}`], gitBin, cwd, env });
  expect(res.ok ? res.commits.map((c) => [c.sha, c.message]) : res.message).toEqual([
    [pasted, `first\ncommit ${"1".repeat(40)}\n\n  缩进\n`],
    [empty, ""],
    [last, "last"],
  ]);
  expect(res.ok ? res.virtualFiles.length : 0).toBe(3);
});

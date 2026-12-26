import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { captureReadOnlyGitBuffer } from "./git-command.ts";
import {
  createOwnerQuoteMatcher,
  extractGitRangeContent,
  extractPrePushAddedTexts,
  extractPrePushFiles,
  resolveNonShimGitBinary,
} from "../index.ts";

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

/** `git hash-object` 不收带空字节的提交，直接写成松散对象文件。 */
function writeLooseCommit(content: Buffer, repoDir = cwd): string {
  const object = Buffer.concat([Buffer.from(`commit ${String(content.length)}\0`), content]);
  const sha = createHash("sha1").update(object).digest("hex");
  const dir = join(repoDir, ".git", "objects", sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, sha.slice(2)), deflateSync(object));
  return sha;
}

function writeCommit(params: {
  readonly message: string | Buffer;
  readonly parent?: string;
  readonly author?: string;
  readonly committer?: string;
  readonly marker?: string;
}): string {
  const header = [
    `tree ${git(["mktree"])}`,
    ...(params.parent !== undefined ? [`parent ${params.parent}`] : []),
    `author ${params.author ?? CLEAN} 1700000000 +0000`,
    `committer ${params.committer ?? CLEAN} 1700000000 +0000`,
    ...(params.marker !== undefined ? [`encoding ${params.marker}`] : []),
    "",
    "",
  ].join("\n");
  return writeLooseCommit(Buffer.concat([Buffer.from(header), Buffer.from(params.message)]));
}

function extractForQuotes(sha: string): ReturnType<typeof extractPrePushAddedTexts> {
  const update = { localRef: "refs/heads/main", localSha: sha, remoteRef: "refs/heads/main", remoteSha: base };
  return extractPrePushAddedTexts({ updates: [update], gitBin, cwd, env });
}

/** 两条路各自拿去查的全部文字。 */
async function readBothPaths(sha: string): Promise<{ readonly quotes: string; readonly leaks: string }> {
  const added = await extractForQuotes(sha);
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

it("代码块里有原话、空字节后面接一大段代码：git log 只显示到空字节的那一段单独查，认得出原话", async () => {
  const quote = "看板首页的待办要按截止日期从近到远排好过期的挪到最上面";
  const matcher = createOwnerQuoteMatcher();
  matcher.addOwnerMessage(quote);
  const shown = `调整排序\n\n\`\`\`\n${quote}\n`;
  const added = await extractForQuotes(writeCommit({ parent: base, message: `${shown}\0${"const total = items.length;\n".repeat(40)}\`\`\`\n` }));
  const texts = added.ok ? added.commits.flatMap((c) => [c.message, ...(c.otherMessages ?? [])]) : [];
  expect(texts.map((text) => matcher.inspect(text).matched)).toEqual([false, true]);
});

const SECRET = ["ghp_", "A1b2C3d4E5f6", "G7h8I9j0K1l2", "M3n4O5p6Q7r8"].join("");
const LEAKS = [TEXT, "青杉渡口七号仓库", SECRET];

/** 编一串字，让 git 转成 UTF-16LE 以后，吐出来的字节正好是 `shown`。 */
function convertsTo(shown: string): string {
  const bytes = Buffer.from(shown, "utf8");
  return (bytes.length % 2 === 0 ? bytes : Buffer.concat([bytes, Buffer.from(" ")])).toString("utf16le");
}

const FORGERIES: readonly { readonly label: string; readonly forge: (known: string) => string }[] = [
  { label: "已有的提交", forge: (known) => `x\n=\ncommit ${known}\n` },
  { label: "已有的提交，连内容都跟原样一样", forge: (known) => `x\n=\ncommit ${known}\n clean\n=\ncommit ${known}\n` },
  { label: "不存在的提交", forge: () => `x\n=\ncommit ${"1".repeat(40)}\n< >` },
];

it.each(FORGERIES)("设成 UTF-16、说明转出来有伪造的分隔行（$label）：一次推三个提交，一个不多一个不少，一个字不丢", async ({ forge }) => {
  git(["config", "i18n.logOutputEncoding", "UTF-16LE"]);
  const first = writeCommit({ parent: base, message: "clean" });
  const forged = writeCommit({ parent: first, message: convertsTo(`${forge(first)}${LEAKS.join("\n")}\nmore\n`) });
  const last = writeCommit({ parent: forged, message: "clean" });
  const added = await extractForQuotes(last);
  const range = await extractGitRangeContent({ revArgs: [`${base}..${last}`], gitBin, cwd, env });
  expect(added.ok ? added.commits.map((c) => c.sha) : added.message).toEqual([first, forged, last]);
  expect(range.ok ? range.commits.map((c) => c.sha) : range.message).toEqual([first, forged, last]);
  for (const leak of LEAKS) expect(await findInBothPaths(last, leak)).toEqual(SHOWN);
});

it("设成 UTF-16、一次推两个分支，后一个的说明冒充前一个：查原话那条路照样看到", async () => {
  git(["config", "i18n.logOutputEncoding", "UTF-16LE"]);
  const first = writeCommit({ parent: base, message: "clean" });
  const second = writeCommit({ parent: base, message: convertsTo(`x\n=\ncommit ${first}\n${TEXT}\n`) });
  const updates = [first, second].map((sha, idx) => ({
    localRef: `refs/heads/b${String(idx)}`, localSha: sha, remoteRef: `refs/heads/b${String(idx)}`, remoteSha: base,
  }));
  const added = await extractPrePushAddedTexts({ updates, gitBin, cwd, env });
  const texts = added.ok ? added.commits.map((c) => [c.message, ...(c.otherMessages ?? [])].join("\n").includes(TEXT)) : added.message;
  expect(texts).toEqual([false, true]);
});

it.each(["author", "committer"] as const)("设成 UTF-16、%s 名字转出来带尖括号和换行：后面的字查密钥那条路都看到", async (role) => {
  git(["config", "i18n.logOutputEncoding", "UTF-16LE"]);
  const name = `${convertsTo(`< >${LEAKS.join(" ")} \n`)} <a@example.invalid>`;
  const { leaks } = await readBothPaths(writeCommit({ parent: base, message: "clean", [role]: name }));
  expect(LEAKS.filter((leak) => !leaks.includes(leak))).toEqual([]);
});

/** 这几种输出编码只写得出少数字符：`source` 转得成，带换行、空格、`=`、`<`、`>` 的别的文字多半转不成。 */
const NARROW_ENCODINGS = [
  { encoding: "ISO_5428", source: "φδνϝυο ξραυ ιαλϟδολπ ϟρολ βιρδ", shown: "zephyr quay lanterns turn blue", inNames: true },
  { encoding: "ISO_11548-1", source: "⡺⡥⡰⡨⡹⡲⠠⡱⡵⡡⡹⠠⡬⡡⡮⡴⡥⡲⡮⡳⠠⡴⡵⡲⡮⠠⡢⡬⡵⡥", shown: "zephyr quay lanterns turn blue", inNames: false },
  { encoding: "BRF", source: "⠵⠑⠏⠓⠽⠗⠀⠟⠥⠁⠽⠀⠴⠂⠆⠒⠲⠢⠖⠶⠦⠔", shown: "ZEPHYR QUAY 0123456789", inNames: true },
  { encoding: "INIS-CYRILLIC", source: "ЗЕПХЫР ЯУАЫ ЛАНТЕРНС ТУРН БЛУЕ", shown: "zephyr quay lanterns turn blue", inNames: true },
];

/** 实际让本机 git 转一次，不按操作系统名字猜能否转换。 */
function canConvertNarrowEncoding(encoding: string, source: string, shown: string): boolean {
  const probeDir = mkdtempSync(join(tmpdir(), "orca-range-probe-"));
  const probeEnv: Record<string, string | undefined> = {
    PATH: process.env["PATH"],
    HOME: probeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const runProbeGit = (args: readonly string[]): string =>
    execFileSync(gitBin, args, { cwd: probeDir, env: probeEnv, stdio: ["pipe", "pipe", "pipe"] }).toString("utf8").trim();
  try {
    runProbeGit(["init", "-q", "-b", "main"]);
    const header = [
      `tree ${runProbeGit(["mktree"])}`,
      `author ${CLEAN} 1700000000 +0000`,
      `committer ${CLEAN} 1700000000 +0000`,
      "",
      "",
    ].join("\n");
    const sha = writeLooseCommit(Buffer.concat([Buffer.from(header), Buffer.from(source)]), probeDir);
    return runProbeGit(["-c", `i18n.logOutputEncoding=${encoding}`, "log", "-n", "1", "--format=%B", sha]).includes(shown);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const PROBED_NARROW_ENCODINGS = NARROW_ENCODINGS.map((entry) => ({
  ...entry,
  converts: canConvertNarrowEncoding(entry.encoding, entry.source, entry.shown),
}));
const CONVERTIBLE_NARROW_ENCODINGS = PROBED_NARROW_ENCODINGS.filter((entry) => entry.converts);
const UNCONVERTIBLE_NARROW_ENCODINGS = PROBED_NARROW_ENCODINGS.filter((entry) => !entry.converts);

// 查密钥那条路的格式里有提交号和分隔用的空字节，多半整段转不成，主干也一样；
// 没有父提交、名字也用这类字写时才转得成（盲文写不出分隔的空字节，还是转不成）。
it.each(CONVERTIBLE_NARROW_ENCODINGS)("设成 $encoding：转出来的说明和名字照样查得到", async ({ encoding, source, shown, inNames }) => {
  git(["config", "i18n.logOutputEncoding", encoding]);
  expect((await readBothPaths(writeCommit({ parent: base, message: source }))).quotes).toContain(shown);
  const person = `${source} <${source.slice(0, 3)}>`;
  const root = writeCommit({ message: source, author: person, committer: person });
  expect(await findInBothPaths(root, shown)).toEqual({ quotes: true, leaks: inNames });
});

it("Linux 上这几种编码都转得出，一种都不落到转不出那一组", () => {
  const missing = process.platform === "linux" ? UNCONVERTIBLE_NARROW_ENCODINGS.map(({ encoding }) => encoding) : [];
  expect(missing).toEqual([]);
});

// 本机字符集转换不认这几种生僻编码时，git 会把原样字节吐出来，不会出现转码后写不出分隔空字节的情况；断言两条路仍能查到 source，证明没有漏查。
it.each(UNCONVERTIBLE_NARROW_ENCODINGS)("设成 $encoding：本机转不出时原样的说明和名字照样查得到", async ({ encoding, source }) => {
  git(["config", "i18n.logOutputEncoding", encoding]);
  const plain = writeCommit({ parent: base, message: source });
  // git log 吐的那一份单独看：对象里那份永远是原样，混在一起查，探错了、git log 读坏了都看不出。
  const added = await extractForQuotes(plain);
  expect(added.ok ? added.commits[0]?.otherMessages?.[0] : added.message).toContain(source);
  const range = await extractGitRangeContent({ revArgs: [`${base}..${plain}`], gitBin, cwd, env });
  // git log 那份和对象那份都要在：git log 读空了不会建那一份，只看第一份会看成对象的。
  const messages = range.ok ? range.virtualFiles.map((f) => f.lines.filter((l) => l.location.includes("message")).map((l) => l.text)) : range.message;
  expect(messages).toEqual([[source], [source]]);
  const person = `${source} <${source.slice(0, 3)}>`;
  const root = writeCommit({ message: source, author: person, committer: person });
  expect(await findInBothPaths(root, source)).toEqual(SHOWN);
  // 说明里也有 source，名字要连着邮箱一起找，才知道名字没漏。
  expect(await findInBothPaths(root, person)).toEqual(SHOWN);
});

it("git log 读到的和对象里读到的各算一份，不拼在一起", async () => {
  git(["config", "i18n.logOutputEncoding", "ISO-8859-1"]);
  const sha = writeCommit({ parent: base, message: GARBLED });
  const added = await extractForQuotes(sha);
  const commit = added.ok ? added.commits[0] : undefined;
  expect([commit?.message, commit?.otherMessages]).toEqual([GARBLED, [`${TEXT}\n`]]);
  const range = await extractGitRangeContent({ revArgs: [`${base}..${sha}`], gitBin, cwd, env });
  const messages = range.ok ? range.virtualFiles.map((f) => f.lines.filter((l) => l.location.includes("message")).map((l) => l.text)) : [];
  expect(messages).toEqual([[TEXT], [GARBLED]]);
});

it("附注标签：git 吐的原样一份，按自己编码读的另算", async () => {
  const header = `object ${base}\ntype commit\ntag v1\ntagger ${CLEAN} 1700000000 +0000\nencoding GBK\n\n`;
  const sha = git(["hash-object", "-t", "tag", "-w", "--stdin"], Buffer.concat([Buffer.from(header), GBK_ZHONGWEN]));
  const asUtf8 = GBK_ZHONGWEN.toString("utf8");
  const update = { localRef: "refs/tags/v1", localSha: sha, remoteRef: "refs/tags/v1", remoteSha: "0".repeat(40) };
  const added = await extractPrePushAddedTexts({ updates: [update], gitBin, cwd, env });
  const tag = added.ok ? added.tags[0] : undefined;
  expect([tag?.message, tag?.otherMessages]).toEqual(["中文", [asUtf8, asUtf8]]);
  const range = await extractGitRangeContent({ revArgs: [], tags: [{ sha, refName: "refs/tags/v1" }], gitBin, cwd, env });
  const bodies = range.ok ? range.virtualFiles.filter((f) => f.locationPrefix.startsWith("tag ")).map((f) => f.lines.at(-1)?.text) : [];
  expect(bodies).toEqual([asUtf8, "中文", asUtf8]);
  const pushed = await extractPrePushFiles({ updates: [update], gitBin, cwd, env });
  const tagFiles = pushed.ok ? pushed.files.filter((f) => f.locationPrefix.startsWith("tag ")) : [];
  expect(tagFiles.map((f) => f.lines.at(-1)?.text)).toEqual([asUtf8, "中文", asUtf8]);
});

/** 一个假 git：参数里带 `part` 的那次退出 3，别的照常。 */
function breakGit(part: string): string {
  const brokenGit = join(cwd, "broken-git");
  writeFileSync(brokenGit, `#!/bin/sh\ncase " $* " in *"${part}"*) exit 3;; esac\nexec "${gitBin}" "$@"\n`, { mode: 0o755 });
  return brokenGit;
}

it.each([
  { part: " log ", addedMessage: "git log -n 1 failed", rangeMessage: "git log --no-walk=unsorted --stdin failed" },
  { part: " cat-file --batch ", addedMessage: "git cat-file --batch failed", rangeMessage: "git cat-file --batch failed" },
])("读提交的哪一次 git 出错都算没查成：$rangeMessage", async ({ part, addedMessage, rangeMessage }) => {
  const sha = writeCommit({ parent: base, message: "clean" });
  const update = { localRef: "refs/heads/main", localSha: sha, remoteRef: "refs/heads/main", remoteSha: base };
  const brokenGit = breakGit(part);
  const added = await extractPrePushAddedTexts({ updates: [update], gitBin: brokenGit, cwd, env });
  const range = await extractGitRangeContent({ revArgs: [`${base}..${sha}`], gitBin: brokenGit, cwd, env });
  expect([added, range].map((res) => (res.ok ? "放行" : res.message))).toEqual([
    expect.stringContaining(addedMessage),
    expect.stringContaining(rangeMessage),
  ]);
});

it("查原话每提交起一次 git log，查泄露对安全编码批量读一次、回退编码逐提交读；对象那边各批量取一次", async () => {
  const calls = join(cwd, "calls.txt");
  const countingGit = join(cwd, "counting-git");
  writeFileSync(countingGit, `#!/bin/sh\necho " $* " >> "${calls}"\nexec "${gitBin}" "$@"\n`, { mode: 0o755 });
  const first = writeCommit({ parent: base, message: "clean" });
  const sha = writeCommit({ parent: first, message: "clean" });
  const update = { localRef: "refs/heads/main", localSha: sha, remoteRef: "refs/heads/main", remoteSha: base };
  const count = (): readonly number[] => {
    const lines = readFileSync(calls, "utf8").split("\n");
    writeFileSync(calls, "");
    return [" cat-file --batch ", " log ", " config --get-regexp ^i18n"].map((part) => lines.filter((line) => line.includes(part)).length);
  };
  for (const { encoding, rangeLogCalls } of [
    { encoding: "", rangeLogCalls: 1 },
    { encoding: "ISO-8859-1", rangeLogCalls: 1 },
    { encoding: "UTF-16LE", rangeLogCalls: 2 },
  ]) {
    if (encoding !== "") git(["config", "i18n.logOutputEncoding", encoding]);
    await extractPrePushAddedTexts({ updates: [update], gitBin: countingGit, cwd, env });
    expect(count()).toEqual([1, 2, 0]);
    await extractGitRangeContent({ revArgs: [`${base}..${sha}`], gitBin: countingGit, cwd, env });
    expect(count()).toEqual([1, rangeLogCalls, 0]);
  }
});

it("说明里贴着「commit <提交号>」、说明是空的：两条路都是提交一个不多一个不少，内容不串", async () => {
  const pasted = writeCommit({ parent: base, message: `first\ncommit ${"1".repeat(40)}\n\n  缩进\n` });
  const empty = writeCommit({ parent: pasted, message: "" });
  const last = writeCommit({ parent: empty, message: "last" });
  const bodies = [[pasted, `first\ncommit ${"1".repeat(40)}\n\n  缩进\n`], [empty, ""], [last, "last"]] as const;
  const added = await extractForQuotes(last);
  expect(added.ok ? added.commits.map((c) => [c.sha, c.message]) : added.message).toEqual(bodies);
  const res = await extractGitRangeContent({ revArgs: [`${base}..${last}`], gitBin, cwd, env });
  expect(res.ok ? res.commits.map((c) => c.sha) : res.message).toEqual([pasted, empty, last]);
});

it("仅设 i18n.commitEncoding=ISO_5428：回退逐提交读取并按本机转码能力检出内容，不静默漏扫", async () => {
  const iso = PROBED_NARROW_ENCODINGS.find((entry) => entry.encoding === "ISO_5428");
  if (iso === undefined) throw new Error("missing ISO_5428 fixture");
  git(["config", "i18n.commitEncoding", "ISO_5428"]);
  const person = `${iso.source} <${iso.source.slice(0, 3)}>`;
  const root = writeCommit({ message: iso.source, author: person, committer: person });
  const expected = iso.converts ? iso.shown : iso.source;
  const added = await extractForQuotes(root);
  expect(added.ok ? added.commits[0]?.otherMessages?.[0] : added.message).toContain(expected);
  const range = await extractGitRangeContent({ revArgs: [`${base}..${root}`], gitBin, cwd, env });
  const messages = range.ok ? range.virtualFiles.map((f) => f.lines.filter((l) => l.location.includes("message")).map((l) => l.text)) : range.message;
  expect(messages).toEqual([[expected], [iso.source]]);
  expect(await findInBothPaths(root, iso.converts ? iso.shown : person)).toEqual(SHOWN);
  const calls = join(cwd, "iso-commit-enc-calls.txt");
  const countingGit = join(cwd, "iso-commit-enc-counting-git");
  writeFileSync(countingGit, `#!/bin/sh\necho " $* " >> "${calls}"\nexec "${gitBin}" "$@"\n`, { mode: 0o755 });
  const first = writeCommit({ parent: base, message: "clean" });
  const second = writeCommit({ parent: first, message: iso.source });
  const res = await extractGitRangeContent({ revArgs: [`${base}..${second}`], gitBin: countingGit, cwd, env });
  expect(res.ok ? res.commits.map((c) => c.sha) : res.message).toEqual([first, second]);
  const logCalls = readFileSync(calls, "utf8").split("\n").filter((line) => line.includes(" log "));
  expect(logCalls).toHaveLength(2);
});

it("仅设 i18n.commitEncoding=UTF-16LE：自动回退逐提交读取且不报错", async () => {
  const calls = join(cwd, "commit-enc-calls.txt");
  const countingGit = join(cwd, "commit-enc-counting-git");
  writeFileSync(countingGit, `#!/bin/sh\necho " $* " >> "${calls}"\nexec "${gitBin}" "$@"\n`, { mode: 0o755 });
  git(["config", "i18n.commitEncoding", "UTF-16LE"]);
  const first = writeCommit({ parent: base, message: "clean" });
  const second = writeCommit({ parent: first, message: convertsTo(`x\n=\ncommit ${first}\n${TEXT}\n`) });
  const res = await extractGitRangeContent({ revArgs: [`${base}..${second}`], gitBin: countingGit, cwd, env });
  expect(res.ok ? res.commits.map((c) => c.sha) : res.message).toEqual([first, second]);
  const leaks = res.ok ? res.virtualFiles.flatMap((f) => f.lines.map((l) => l.text)).join("\n") : "";
  expect(leaks).toContain(TEXT);
  const logCalls = readFileSync(calls, "utf8").split("\n").filter((line) => line.includes(" log "));
  expect(logCalls).toHaveLength(2);
});

it("显式将 i18n.logOutputEncoding 设为空串时回退逐提交读取", async () => {
  const calls = join(cwd, "empty-enc-calls.txt");
  const countingGit = join(cwd, "empty-enc-counting-git");
  writeFileSync(countingGit, `#!/bin/sh\necho " $* " >> "${calls}"\nexec "${gitBin}" "$@"\n`, { mode: 0o755 });
  git(["config", "i18n.logOutputEncoding", ""]);
  const first = writeCommit({ parent: base, message: "one" });
  const second = writeCommit({ parent: first, message: "two" });
  const res = await extractGitRangeContent({ revArgs: [`${base}..${second}`], gitBin: countingGit, cwd, env });
  expect(res.ok ? res.commits.map((c) => c.sha) : res.message).toEqual([first, second]);
  const logCalls = readFileSync(calls, "utf8").split("\n").filter((line) => line.includes(" log "));
  expect(logCalls).toHaveLength(2);
});

it("大 stdin 且子进程提前关闭 stdin 仍 exit 0 时返回非 0 并报告 stdin 未写完", async () => {
  const earlyCloseGit = join(cwd, "early-close-git");
  writeFileSync(earlyCloseGit, "#!/bin/sh\nexec 0<&-\nexit 0\n", { mode: 0o755 });
  const payload = Buffer.alloc(512 * 1024, "a");
  const res = await captureReadOnlyGitBuffer(
    earlyCloseGit,
    ["diff-tree", "-r", "--root", "-m", "-M", "-z", "--no-abbrev", "--stdin"],
    cwd,
    env,
    { stdin: payload },
  );
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toMatch(/stdin/i);
  expect(res.stderr).toMatch(/incomplete|failed to write/i);
});

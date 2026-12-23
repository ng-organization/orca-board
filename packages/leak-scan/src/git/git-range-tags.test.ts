import { expect, it } from "vitest";
import { decodeGitObjectText, parseProbedCommits, readGitIdentity, splitBatchObjects } from "./git-range-tags.ts";

const AUTHOR_LINE = "author Test <test@example.invalid> 1700000000 +0000";
const GBK_ZHONGWEN = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
/** GBK 的「联通」恰好也是合法的 UTF-8。 */
const GBK_LIANTONG = Buffer.from([0xc1, 0xaa, 0xcd, 0xa8]);

function objectBytes(marker: string | undefined, ...body: readonly (string | Buffer)[]): Buffer {
  const header = [AUTHOR_LINE, ...(marker !== undefined ? [`encoding ${marker}`] : []), "", ""].join("\n");
  return Buffer.concat([header, ...body].map((part) => (typeof part === "string" ? Buffer.from(part, "utf8") : part)));
}

function readBodies(bytes: Buffer): readonly string[] | string {
  const res = decodeGitObjectText(bytes);
  return res.ok ? res.views.map((view) => view.body) : res.reason;
}

it("没有标记、标记 UTF-8、纯英文配别的标记：只有一种读法", () => {
  expect(readBodies(objectBytes(undefined, "中文说明\n\n第二段\n"))).toEqual(["中文说明\n\n第二段\n"]);
  expect(readBodies(objectBytes("UTF-8", "中文说明"))).toEqual(["中文说明"]);
  expect(readBodies(objectBytes("GBK", "plain subject"))).toEqual(["plain subject"]);
});

it("标记 GBK：先给按标记解的，再给按 UTF-8 读的", () => {
  expect(readBodies(objectBytes("GBK", GBK_ZHONGWEN))).toEqual(["中文", GBK_ZHONGWEN.toString("utf8")]);
  expect(readBodies(objectBytes("gbk", GBK_LIANTONG))).toEqual(["联通", GBK_LIANTONG.toString("utf8")]);
});

it.each(["GBK", "ISO-8859-1"])("标记 %s、字节大半是 UTF-8 又夹着坏字节：解得通也留着 UTF-8 的读法", (marker) => {
  const bodies = readBodies(objectBytes(marker, "编造的说明文字", Buffer.from([0x0a, 0xd6, 0xd0])));
  expect(typeof bodies === "string" ? bodies : bodies.some((body) => body.includes("编造的说明文字"))).toBe(true);
});

it.each([
  { label: "编码名认不得", bytes: objectBytes("x-no-such-charset", "clean"), reason: /unknown encoding/u },
  { label: "编码名是空的", bytes: objectBytes("", "clean"), reason: /unknown encoding/u },
  { label: "UTF-16 读不了提交头", bytes: objectBytes("UTF-16LE", "clean"), reason: /cannot be in/u },
  { label: "字节跟标记对不上", bytes: objectBytes("GBK", Buffer.from([0xff, 0xff])), reason: /do not match/u },
  ...["US-ASCII", "ascii", "ANSI_X3.4-1968"].flatMap((marker) => [
    { label: `标记 ${marker}，字节是 GBK`, bytes: objectBytes(marker, GBK_ZHONGWEN), reason: /do not match/u },
    { label: `标记 ${marker}，字节是 UTF-8`, bytes: objectBytes(marker, "中文"), reason: /do not match/u },
  ]),
  { label: "没标记又不是 UTF-8", bytes: objectBytes(undefined, GBK_ZHONGWEN), reason: /not valid UTF-8/u },
])("解不出来就说为什么，不带内容：$label", ({ bytes, reason }) => {
  const res = decodeGitObjectText(bytes);
  expect(res.ok ? "" : res.reason).toMatch(reason);
  expect(res.ok ? "" : res.reason).not.toMatch(/x-no-such-charset|clean|\ufffd/u);
});

it("标记 US-ASCII、内容也是纯英文：照常读", () => {
  expect(readBodies(objectBytes("US-ASCII", "plain subject"))).toEqual(["plain subject"]);
});

it.each(["ISO-8859-1", "windows-1252"])("标记 %s、字节其实是 GBK：多给一份按 GB18030 读的", (marker) => {
  expect(readBodies(objectBytes(marker, GBK_ZHONGWEN))).toContain("中文");
});

it("标记 ISO-8859-1、字节真是西文：不拿 GB18030 乱读", () => {
  const bytes = Buffer.from("Mise à jour du café", "latin1");
  expect(readBodies(objectBytes("ISO-8859-1", bytes))).toEqual(["Mise à jour du café", bytes.toString("utf8")]);
});

it.each([
  { label: "类型不对", output: "a1 tag 3\nabc\n" },
  { label: "对象不在", output: "a1 missing\n" },
  { label: "内容少了几个字节", output: "a1 commit 3\nab" },
  { label: "只差结尾的换行", output: "a1 commit 3\nabc" },
  { label: "什么都没吐", output: "" },
])("批量取对象，$label：当成没取到，不当成取完了", ({ output }) => {
  expect(splitBatchObjects(Buffer.from("a1 commit 3\nabc\n"), "commit", ["a1"])).toEqual({ ok: true, objects: [Buffer.from("abc")] });
  expect(splitBatchObjects(Buffer.from(output), "commit", ["a1"]).ok).toBe(false);
});

it("只认提交头里的编码标记：正文和续行里的不算", () => {
  expect(readBodies(objectBytes(undefined, "encoding x-no-such-charset\n"))).toEqual(["encoding x-no-such-charset\n"]);
  const signed = Buffer.from(`${AUTHOR_LINE}\ngpgsig a\n encoding x-no-such-charset\n\n正文`, "utf8");
  expect(readBodies(signed)).toEqual(["正文"]);
});

it("名字和邮箱：写坏的行也读得全，只不读最后一个 > 后面的", () => {
  const read = (line: string): unknown => readGitIdentity(`tree 0\n${line}\nother x`, "author");
  expect(read(AUTHOR_LINE)).toEqual({ name: "Test", email: "test@example.invalid" });
  expect(read("author A <b> C <d> 1 +0000")).toEqual({ name: "A", email: "b> C <d" });
  expect(read("author A <b> 这里不查 1 +0000")).toEqual({ name: "A", email: "b" });
  expect(read("author 没有邮箱")).toEqual({ name: "没有邮箱", email: "" });
  expect(read("author A> <b 1")).toEqual({ name: "A> <b 1", email: "" });
  expect(read("committer A <b> 1 +0000")).toEqual({ name: "", email: "" });
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function parseProbed(text: string): ReturnType<typeof parseProbedCommits> {
  return parseProbedCommits(Buffer.from(text, "utf8"));
}

it("没转过码：每个提交一份，缩进去掉，正文里贴的提交行和等号不算数", () => {
  expect(parseProbed(`commit ${SHA_A}\n 说明\n \n commit ${SHA_B}\n =\n   缩进\n\n=\ncommit ${SHA_B}\n\n=\n`)).toEqual([
    { sha: SHA_A, shown: `说明\n\ncommit ${SHA_B}\n=\n  缩进\n` },
    { sha: SHA_B, shown: "" },
  ]);
  expect(parseProbed("")).toEqual([]);
});

it.each([
  { label: "伪造的分隔行让拆出来的看着跟原样一样，git 自己的收尾行变了样", text: `commit ${SHA_A}\n clean\n=\ncommit ${SHA_B}\n clean\n\0=\0\n` },
  { label: "伪造的那份正好收了尾，后面多出转过的收尾行", text: `commit ${SHA_A}\n clean\n=\n\0=\0\n` },
  { label: "正文有一行没缩进", text: `commit ${SHA_A}\n clean\nx\n=\n` },
  { label: "最后一个没收尾", text: `commit ${SHA_A}\n clean\n` },
  { label: "结尾缺换行", text: `commit ${SHA_A}\n clean\n=` },
  { label: "开头不是提交行", text: ` clean\n=\n` },
])("$label：整份不信", ({ text }) => {
  expect(parseProbed(text)).toBeNull();
});

import { expect, it } from "vitest";
import { decodeGitObjectText, readGitIdentity } from "./git-range-tags.ts";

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
  { label: "没标记又不是 UTF-8", bytes: objectBytes(undefined, GBK_ZHONGWEN), reason: /not valid UTF-8/u },
])("解不出来就说为什么，不带内容：$label", ({ bytes, reason }) => {
  const res = decodeGitObjectText(bytes);
  expect(res.ok ? "" : res.reason).toMatch(reason);
  expect(res.ok ? "" : res.reason).not.toMatch(/x-no-such-charset|clean|\ufffd/u);
});

it("只认提交头里的编码标记：正文和续行里的不算", () => {
  expect(readBodies(objectBytes(undefined, "encoding x-no-such-charset\n"))).toEqual(["encoding x-no-such-charset\n"]);
  const signed = Buffer.from(`${AUTHOR_LINE}\ngpgsig a\n encoding x-no-such-charset\n\n正文`, "utf8");
  expect(readBodies(signed)).toEqual(["正文"]);
});

it("名字和邮箱：写坏的行也不丢字", () => {
  const read = (line: string): unknown => readGitIdentity(`tree 0\n${line}\nother x`, "author");
  expect(read(AUTHOR_LINE)).toEqual({ name: "Test", email: "test@example.invalid" });
  expect(read("author A <b> C <d> 1 +0000")).toEqual({ name: "A", email: "b> C <d" });
  expect(read("author 没有邮箱")).toEqual({ name: "没有邮箱", email: "" });
  expect(read("author A> <b 1")).toEqual({ name: "A> <b 1", email: "" });
  expect(read("committer A <b> 1 +0000")).toEqual({ name: "", email: "" });
});

import { expect, it } from "vitest";
import { parseCatFileBatch, parseTreeBlobs } from "./replay-git.ts";

const COMMIT_SHA = "1111111111111111111111111111111111111111";
const OID_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OID_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OID_C = "cccccccccccccccccccccccccccccccccccccccc";
const OID_SUB = "dddddddddddddddddddddddddddddddddddddddd";

function batchEntry(oid: string, content: string, type = "blob"): Buffer {
  const body = Buffer.from(content, "utf8");
  const header = Buffer.from(`${oid} ${type} ${String(body.length)}\n`, "utf8");
  return Buffer.concat([header, body, Buffer.from("\n", "utf8")]);
}

it("parseTreeBlobs 按 NUL 分隔解析 blob 对象号，保留含换行和制表符的路径并跳过非 blob 条目", () => {
  const raw = [
    `100644 blob ${OID_A}\tpackages/demo/alpha\nbeta.ts`,
    `100755 blob ${OID_B}\tpackages/demo/with\ttab and space.ts`,
    `120000 blob ${OID_C}\tpackages/demo/link.ts`,
    `160000 commit ${OID_SUB}\tpackages/sub`,
    `040000 tree ${OID_SUB}\tpackages/dir`,
    "",
  ].join("\0");

  const blobs = parseTreeBlobs(Buffer.from(raw, "utf8"));

  expect(blobs.get("packages/demo/alpha\nbeta.ts")).toBe(OID_A);
  expect(blobs.get("packages/demo/with\ttab and space.ts")).toBe(OID_B);
  expect(blobs.get("packages/demo/link.ts")).toBe(OID_C);
  expect(blobs.has("packages/sub")).toBe(false);
  expect(blobs.has("packages/dir")).toBe(false);
  expect(parseTreeBlobs(Buffer.alloc(0)).size).toBe(0);
});

it("parseCatFileBatch 按字节长度读取多个 blob，兼容多字节 UTF-8、空文件和内嵌换行", () => {
  const textA = "你好\n世界";
  const textB = "";
  const textC = "export const ok = true;\n";
  const output = Buffer.concat([
    batchEntry(OID_A, textA),
    batchEntry(OID_B, textB),
    batchEntry(OID_C, textC),
  ]);

  const contents = parseCatFileBatch({
    output,
    sha: COMMIT_SHA,
    requests: [
      { oid: OID_A, path: "a\nb.ts" },
      { oid: OID_B, path: "empty.ts" },
      { oid: OID_C, path: "c.ts" },
    ],
  });

  expect(contents.get(OID_A)).toBe(textA);
  expect(contents.get(OID_B)).toBe(textB);
  expect(contents.get(OID_C)).toBe(textC);
  expect(parseCatFileBatch({ output: Buffer.alloc(0), sha: COMMIT_SHA, requests: [] }).size).toBe(0);
});

it("parseCatFileBatch 遇到缺失对象、类型不是 blob、对象号错位或输出截断时抛错并写明文件路径", () => {
  const missingOut = Buffer.from(`${OID_A} missing\n`, "utf8");
  expect(() =>
    parseCatFileBatch({
      output: missingOut,
      sha: COMMIT_SHA,
      requests: [{ oid: OID_A, path: ".github/workflows/missing.yml" }],
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 .github/workflows/missing.yml`);

  expect(() =>
    parseCatFileBatch({
      output: batchEntry(OID_A, "commit body", "commit"),
      sha: COMMIT_SHA,
      requests: [{ oid: OID_A, path: "packages/sub" }],
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 packages/sub`);

  expect(() =>
    parseCatFileBatch({
      output: batchEntry(OID_B, "wrong"),
      sha: COMMIT_SHA,
      requests: [{ oid: OID_A, path: "packages/a.ts" }],
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 packages/a.ts`);

  expect(() =>
    parseCatFileBatch({
      output: Buffer.from(`${OID_A} blob notanumber\n`, "utf8"),
      sha: COMMIT_SHA,
      requests: [{ oid: OID_A, path: "packages/bad-size.ts" }],
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 packages/bad-size.ts`);

  expect(() =>
    parseCatFileBatch({
      output: Buffer.from(`${OID_A} blob 10\nshort`, "utf8"),
      sha: COMMIT_SHA,
      requests: [{ oid: OID_A, path: "packages/truncated.ts" }],
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 packages/truncated.ts`);

  expect(() =>
    parseCatFileBatch({
      output: Buffer.from(`${OID_A} blob 4\nabcdX`, "utf8"),
      sha: COMMIT_SHA,
      requests: [{ oid: OID_A, path: "packages/no-eol.ts" }],
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 packages/no-eol.ts`);
});

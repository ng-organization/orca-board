import { expect, it } from "vitest";
import {
  formatGitObjectError,
  parseCatFileBatch,
  parseCatFileBatchResult,
  parseTreeBlobs,
} from "./replay-git.ts";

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

it("parseCatFileBatchResult 在非零退出时优先把 stderr 对象号或未完成条目对应回文件路径", () => {
  const requests = [
    { oid: OID_A, path: "packages/ok.ts" },
    { oid: OID_B, path: ".github/workflows/trunc.yml" },
  ];

  // stderr 点到了截断的对象号（即使 stdout 已提前吐出部分内容或被缓冲），也要报出对应文件路径并保留原话。
  expect(() =>
    parseCatFileBatchResult({
      code: 128,
      stdout: batchEntry(OID_A, "ok"),
      stderr: `fatal: unable to stream ${OID_B} to stdout`,
      sha: COMMIT_SHA,
      requests,
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 .github/workflows/trunc.yml（git cat-file 退出码 128：fatal: unable to stream ${OID_B} to stdout）`);

  // stderr 没有对象号时，靠已收到的 stdout 定位到首个未完成的文件。
  expect(() =>
    parseCatFileBatchResult({
      code: 128,
      stdout: Buffer.concat([batchEntry(OID_A, "ok"), Buffer.from(`${OID_B} blob 10\nhalf`, "utf8")]),
      stderr: "fatal: unexpected disconnect",
      sha: COMMIT_SHA,
      requests,
    }),
  ).toThrow(`无法从 ${COMMIT_SHA} 读取 .github/workflows/trunc.yml（git cat-file 退出码 128：fatal: unexpected disconnect）`);

  // 全部条目完整但退出码仍非零时，仍判错并保留退出码和 stderr。
  expect(() =>
    parseCatFileBatchResult({
      code: 128,
      stdout: Buffer.concat([batchEntry(OID_A, "ok"), batchEntry(OID_B, "done")]),
      stderr: "fatal: trailing failure",
      sha: COMMIT_SHA,
      requests,
    }),
  ).toThrow("git cat-file 退出码 128：fatal: trailing failure");

  // 正常退出码 0 时按原样返回内容。
  const contents = parseCatFileBatchResult({
    code: 0,
    stdout: Buffer.concat([batchEntry(OID_A, "ok"), batchEntry(OID_B, "done")]),
    stderr: "",
    sha: COMMIT_SHA,
    requests,
  });
  expect(contents.get(OID_A)).toBe("ok");
  expect(contents.get(OID_B)).toBe("done");
});

it("formatGitObjectError 按报错里的对象号补上文件路径并保留 git 原话", () => {
  const blobMap = new Map<string, string>([
    ["packages/demo/only-test.json", OID_A],
    ["packages/demo/copy-of-test.json", OID_A],
    ["packages/demo/old-only.ts", OID_B],
  ]);
  const corruptMsg = `error: corrupt loose object '${OID_A}'\nfatal: loose object ${OID_A} is corrupt`;

  // 指定本次请求的路径时，优先点名请求列表里的文件，避免误报同内容的另一份文件。
  expect(
    formatGitObjectError({
      sha: COMMIT_SHA,
      errorMessage: corruptMsg,
      blobMap,
      candidatePaths: ["packages/demo/only-test.json"],
    }),
  ).toBe(`无法从 ${COMMIT_SHA} 读取 packages/demo/only-test.json（${corruptMsg}）`);

  // 未指定请求路径（如 git worktree add）时，从整棵文件树反查并按字典序全部点名。
  expect(
    formatGitObjectError({
      sha: COMMIT_SHA,
      errorMessage: corruptMsg,
      blobMap,
    }),
  ).toBe(`无法从 ${COMMIT_SHA} 读取 packages/demo/copy-of-test.json、packages/demo/only-test.json（${corruptMsg}）`);

  // 兼容大写十六进制对象号及单文件命中。
  const upperMsg = `fatal: loose object ${OID_B.toUpperCase()} is corrupt`;
  expect(
    formatGitObjectError({
      sha: COMMIT_SHA,
      errorMessage: upperMsg,
      blobMap,
    }),
  ).toBe(`无法从 ${COMMIT_SHA} 读取 packages/demo/old-only.ts（${upperMsg}）`);

  // 报错里没有对象号或对象号不在文件树里时，原样返回。
  expect(
    formatGitObjectError({
      sha: COMMIT_SHA,
      errorMessage: "fatal: not a git repository",
      blobMap,
    }),
  ).toBe("fatal: not a git repository");
  expect(
    formatGitObjectError({
      sha: COMMIT_SHA,
      errorMessage: `fatal: loose object ${OID_C} is corrupt`,
      blobMap,
    }),
  ).toBe(`fatal: loose object ${OID_C} is corrupt`);
});

// 解不出来的提交和标签当场拦下：说清是哪个对象、为什么，不带出内容；两条检查各自都要拦。
//
// 前半的内容全是干净的，拦下只能是因为解不出来。后半字节跟标记对不上、硬解却不报错，里面的内容不许混过去；
// 硬解报不报错跟字节数的单双有关，所以同一段内容补一个字符再试一次。
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  BLOCKED,
  CLEAN_PERSON,
  PRIVATE_KIND,
  QUOTE_KIND,
  SECRET_KIND,
  commitUpdate,
  createCheckRepo,
  gbk,
  summarize,
  tagUpdate,
  utf8,
  writeCommit,
  writeTag,
  type CheckPath,
  type CheckRepo,
  type CommitSpec,
  type TagSpec,
} from "./git-encoded-test-fixture.ts";

const CONTENT = "这一段是干净的说明文字";
const GBK_NAME = "编造的作者名字";
const PATHS: readonly CheckPath[] = ["quotes", "leaks"];
const PATH_LABEL: Readonly<Record<CheckPath, string>> = { quotes: "查原话", leaks: "查密钥和私人词" };
/** 提示里得说到是编码的问题。 */
const REASON_RE = /编码|encod|utf-?8/iu;

/** 结尾多出来的 0xFF 在 GBK 里没有对应的字。 */
function brokenGbk(text: string): Buffer {
  return Buffer.concat([gbk(text), Buffer.from([0xff, 0xff, 0x0a])]);
}

let repo: CheckRepo;

beforeEach(async () => {
  repo = await createCheckRepo();
});

afterEach(() => {
  repo.cleanup();
});

function withPaths<T extends object>(cases: readonly T[]): readonly (T & { readonly path: CheckPath; readonly pathLabel: string })[] {
  return cases.flatMap((item) => PATHS.map((path) => ({ ...item, path, pathLabel: PATH_LABEL[path] })));
}

const BAD_COMMITS: readonly { readonly label: string; readonly content: string; readonly spec: CommitSpec }[] = [
  { label: "编码名认不得", content: CONTENT, spec: { message: CONTENT, marker: "x-no-such-charset", encode: utf8 } },
  { label: "标记 GBK，字节不是合法 GBK", content: CONTENT, spec: { message: CONTENT, marker: "GBK", encode: brokenGbk } },
  { label: "标记 UTF-8，字节是 GBK", content: CONTENT, spec: { message: CONTENT, marker: "UTF-8", encode: gbk } },
  { label: "没有标记，说明不是合法 UTF-8", content: CONTENT, spec: { message: CONTENT, encode: gbk } },
  {
    label: "没有标记，只有作者名不是合法 UTF-8",
    content: GBK_NAME,
    spec: { message: "clean subject", author: { ...CLEAN_PERSON, name: GBK_NAME }, encode: gbk },
  },
];

it.each(withPaths(BAD_COMMITS))("标准 3：$label 的提交，$pathLabel 时当场拦下，说清哪个提交、为什么", async ({ path, content, spec }) => {
  const sha = writeCommit(repo, spec);
  const output = await repo.check(path, commitUpdate(repo, sha));
  expect({ ...summarize(output, sha, content), saysWhy: REASON_RE.test(output ?? "") }, output ?? "放行了").toEqual({ ...BLOCKED, saysWhy: true });
});

const BAD_TAGS: readonly { readonly label: string; readonly spec: TagSpec }[] = [
  { label: "编码名认不得", spec: { message: CONTENT, marker: "x-no-such-charset", encode: utf8 } },
  { label: "没有标记，说明不是合法 UTF-8", spec: { message: CONTENT, encode: gbk } },
];

it.each(withPaths(BAD_TAGS))("标准 3、5：$label 的附注标签，$pathLabel 时当场拦下，说清哪个标签、为什么", async ({ path, spec }) => {
  const sha = writeTag(repo, spec);
  const output = await repo.check(path, tagUpdate(sha));
  expect({ ...summarize(output, sha, CONTENT), saysWhy: REASON_RE.test(output ?? "") }, output ?? "放行了").toEqual({ ...BLOCKED, saysWhy: true });
});

const PADDED_SUBJECTS = ["release notes", "release notes."] as const;

const MISMATCHED = [
  { marker: "GBK", kind: QUOTE_KIND },
  { marker: "GBK", kind: PRIVATE_KIND },
  { marker: "ISO-8859-1", kind: QUOTE_KIND },
  { marker: "ISO-8859-1", kind: PRIVATE_KIND },
  { marker: "UTF-16LE", kind: QUOTE_KIND },
  { marker: "UTF-16LE", kind: PRIVATE_KIND },
  { marker: "UTF-16LE", kind: SECRET_KIND },
].map((item) => ({ ...item, leak: item.kind.label }));

it.each(MISMATCHED)("标准 3：标记 $marker，字节其实是 UTF-8，提交说明里的$leak 混不过去", async ({ marker, kind }) => {
  for (const subject of PADDED_SUBJECTS) {
    const sha = writeCommit(repo, { message: `${subject}\n\n${kind.text}`, marker });
    const output = await repo.check(kind.path, commitUpdate(repo, sha));
    expect(summarize(output, sha, kind.text), output ?? "放行了").toEqual(BLOCKED);
  }
});

it.each(MISMATCHED)("标准 3、5：标记 $marker，字节其实是 UTF-8，附注标签说明里的$leak 混不过去", async ({ marker, kind }) => {
  for (const subject of PADDED_SUBJECTS) {
    const sha = writeTag(repo, { message: `${subject}\n\n${kind.text}`, marker });
    const output = await repo.check(kind.path, tagUpdate(sha));
    expect(summarize(output, sha, kind.text), output ?? "放行了").toEqual(BLOCKED);
  }
});

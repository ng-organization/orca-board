// 补充测试：跟标准输入同一类的边角写法，--help 混用、连写短参数夹 =、gh api 用 GET 时从文件取内容、标准输入就是引用文件。
// 除了核对当前目录那条只看解析结果，一律起真的入口进程；真 gh 是只记参数和标准输入的假脚本，不联网、不真发。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { analyzeGhCommand } from "@orca-board/outbound-args";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CLEAN_INPUT,
  DIRTY_INPUT,
  callsAsText,
  createGhStdinFixture,
  titled,
  type GhStdinFixture,
} from "./outbound-gh-stdin-test-fixture.ts";

let fx: GhStdinFixture;

beforeAll(async () => {
  fx = await createGhStdinFixture();
  await writeFile(join(fx.tempDir, "clean.txt"), CLEAN_INPUT, "utf8");
  await writeFile(join(fx.tempDir, "dirty.txt"), DIRTY_INPUT.密钥, "utf8");
});

afterAll(async () => {
  await fx.cleanup();
});

it.each(titled([
  { args: ["gist", "create", "--help", "--help=false"] },
  { args: ["gist", "create", "-h", "--help=false"] },
  { args: ["gist", "--help", "create", "--help=false"] },
  { args: ["--help", "gist", "create", "--help=false"] },
]))("$title 最后关掉了 --help，管道里带密钥照样拦下", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("标准输入");
});

it.each(titled([
  { args: ["issue", "comment", "1", "--editor", "--help", "--help=false"] },
  { args: ["pr", "comment", "1", "-eh", "--help=false"] },
  { args: ["issue", "create", "-h", "--help=false"] },
  { args: ["--help", "issue", "comment", "1", "--editor", "--help=false"] },
]))("$title 最后关掉了 --help，没查过的管道内容不交给真 gh", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "" }] });
});

it.each(
  ["--help=false", "--help=0", "--help=f", "--help=F", "--help=False", "--help=FALSE", "-h=0", "-eh=false"].flatMap((off) => [
    { off, label: "写在最前面", args: ["--help", "issue", "comment", "1", "--body", DIRTY_INPUT.密钥, off] },
    { off, label: "写在子命令后面", args: ["gist", "create", "--help", off] },
  ]),
)("--help $label ，又写了 $off ，带密钥的到不了真 gh", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("已拦下");
});

it.each(titled([
  { args: ["--help", "api", "-X", "GET", "search/issues", "--input", "-", "--help=0"] },
  { args: ["--help", "my-alias"] },
  { args: ["-h", "my-alias"] },
  { args: ["-h", "-R", "my-alias"] },
  { args: ["-h", "--repo", "my-alias"] },
  { args: ["-h", "pr", "list"] },
  { args: ["issue", "-h", "list", "my-alias"] },
  { args: ["--version", "my-alias"] },
  { args: ["my-alias", "--help"] },
  { args: ["my-alias", "-h"] },
]))("$title 真 gh 可能会执行，管道里带密钥的到不了真 gh", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("已拦下");
});

it("--help 写在最前面、后面又关掉的，正文里的密钥照样拦下", async () => {
  const res = await fx.run(["--help", "issue", "comment", "1", "--body", DIRTY_INPUT.密钥, "--help=false"], "", "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("--body");
});

it.each(titled([
  { args: ["issue", "comment", "1", "--editor", "--help", "--help=false"] },
  { args: ["issue", "--help", "comment", "1", "--editor", "--help=false"] },
  { args: ["api", "repos/:owner/:repo/issues", "--help", "--help=false"] },
  { args: ["pr", "list", "--help", "--help=false"] },
  { args: ["pr", "--help", "list", "--help=false"] },
]))("$title 最后关掉了 --help，照样要核对当前目录是哪个仓库", ({ args }) => {
  const options = { boundRepo: "o/r" };
  expect(analyzeGhCommand(args, options)).toMatchObject({ usesCwdRepo: true });
  expect(analyzeGhCommand(args.filter((arg) => arg !== "--help=false"), options)).not.toHaveProperty("usesCwdRepo");
});

it.each(titled([
  { args: ["api", "-X", "GET", "search/issues", "-iF=q=@-"] },
  { args: ["api", "repos/o/r/issues", "-iF=body=@-"] },
  { args: ["api", "-X", "GET", "search/issues", "-iF=q=@dirty.txt"] },
  { args: ["api", "repos/o/r/issues", "-iF=body=@dirty.txt"] },
  { args: ["issue", "comment", "1", "-eF=-"] },
  { args: ["issue", "comment", "1", "-eF=dirty.txt"] },
]))("$title 连写的短参数里夹着 =，带密钥拦下", async ({ args }) => {
  const fromStdin = args.some((arg) => arg.endsWith("-"));
  const res = await fx.run(args, fromStdin ? DIRTY_INPUT.密钥 : CLEAN_INPUT, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toMatch(/gitleaks 检出/u);
});

it.each(titled([
  { args: ["api", "-iX=GET", "search/issues", "-f"] },
  { args: ["api", "-iX=HEAD", "search/issues", "-f"] },
]))("$title 方法连写又带 =，字段里带密钥拦下，干净的原样发出", async ({ args }) => {
  const dirty = await fx.run([...args, `q=${DIRTY_INPUT.密钥}`], "", "管道");
  expect({ code: dirty.code, calls: callsAsText(dirty) }).toEqual({ code: 1, calls: [] });
  expect(dirty.output).toMatch(/gitleaks 检出/u);
  const cleanArgs = [...args, "q=干净"];
  const clean = await fx.run(cleanArgs, "", "管道");
  expect({ code: clean.code, calls: callsAsText(clean) }).toEqual({ code: 0, calls: [{ args: cleanArgs, stdin: "" }] });
});

it("短参数后面只有一个 = 时，跟 gh 一样把 = 当成值，去查叫 = 的文件", () => {
  expect(analyzeGhCommand(["issue", "comment", "1", "-F="])).toMatchObject({ kind: "outbound", fileRefs: [{ pathText: "=" }] });
});

it.for(titled([
  { args: ["--help"] },
  { args: ["-h"] },
  { args: ["--version"] },
  { args: ["--help", "issue"] },
  { args: ["issue", "--help"] },
  { args: ["issue", "-h"] },
  { args: ["secret", "--help"] },
  { args: ["help", "my-alias"] },
  { args: ["--help", "issue", "create"] },
  { args: ["gist", "--help", "create"] },
  { args: ["gist", "create", "-h"] },
]))("$title 只看说明，标准输入一直不关也正常结束", async ({ args }, { signal }) => {
  const res = await fx.runWithOpenStdin(args, signal);
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "没读" }] });
});

it.each(titled([
  { args: ["api", "-X", "GET", "search/issues", "-F", "q=@dirty.txt"] },
  { args: ["api", "-X", "GET", "search/issues", "--input", "dirty.txt"] },
  { args: ["api", "-X", "GET", "search/issues", "--input", "/dev/stdin"] },
]))("$title 用 GET 从文件取内容，带密钥拦下", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "重定向的文件");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("已拦下");
});

it("引用的文件干净、重定向进来的是另一个带密钥的文件，真 gh 收到空的", async () => {
  const args = ["issue", "comment", "1", "--body-file", "clean.txt"];
  const res = await fx.run(args, DIRTY_INPUT.密钥, "重定向的文件");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "" }] });
});

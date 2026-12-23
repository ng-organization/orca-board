// 补充测试：跟标准输入同一类的边角写法，--help 混用、gh api 用 GET 时从文件取内容、标准输入就是引用文件。
// 一律起真的入口进程；真 gh 是只记参数和标准输入的假脚本，不联网、不真发。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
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
]))("$title 最后关掉了 --help，管道里带密钥照样拦下", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("标准输入");
});

it.for(titled([
  { args: ["gist", "--help", "create"] },
  { args: ["gist", "create", "--help=true"] },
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

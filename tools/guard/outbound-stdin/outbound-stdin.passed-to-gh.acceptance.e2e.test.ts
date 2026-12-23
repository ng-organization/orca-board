// 验收测试：没查过的标准输入到不了真 gh；终端照旧；不关标准输入也不卡（标准 3、5、6、8）。
// 一律起真的入口进程、接真的标准输入；真 gh 是只记参数和标准输入的假脚本，不联网、不真发。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CLEAN_INPUT,
  DIRTY_INPUT,
  callsAsText,
  createGhStdinFixture,
  type GhStdinFixture,
  type StdinSource,
} from "./outbound-gh-stdin-test-fixture.ts";

let fx: GhStdinFixture;

beforeAll(async () => {
  fx = await createGhStdinFixture();
  await writeFile(join(fx.tempDir, "clean.txt"), CLEAN_INPUT, "utf8");
});

afterAll(async () => {
  await fx.cleanup();
});

interface ArgsCase {
  readonly label: string;
  readonly args: readonly string[];
}

// ---------- 标准 3：标准输入是终端 ----------

it.each<ArgsCase>([
  { label: "gist create 没给文件名", args: ["gist", "create"] },
  { label: "issue create 要人接着填", args: ["issue", "create", "--title", "干净的标题"] },
])("标准 3：$label ，不读终端、不卡住，真 gh 拿到的还是终端", async ({ args }) => {
  const res = await fx.runOnTerminal(args);
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "终端" }] });
});

// ---------- 标准 5：没登记过的子命令 ----------

it.each<ArgsCase>([
  { label: "gh 有、检查没登记的", args: ["ssh-key", "add"] },
  { label: "gh 以后才加的", args: ["future-group", "publish"] },
])("标准 5：$label 子命令，管道里内容再干净也直接拒绝", async ({ args }) => {
  const res = await fx.run(args, CLEAN_INPUT, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
  expect(res.output).toContain("未识别的 gh 子命令");
});

// ---------- 标准 6：没查过的标准输入到不了真 gh ----------

it.each<ArgsCase & { readonly source: StdinSource }>([
  { label: "issue comment 正文写在参数里", args: ["issue", "comment", "1", "--body", "干净"], source: "管道" },
  { label: "issue comment 正文写在参数里", args: ["issue", "comment", "1", "--body", "干净"], source: "重定向的文件" },
  { label: "gist create 给了文件", args: ["gist", "create", "clean.txt"], source: "管道" },
  { label: "gist edit 没给文件、gh 会开编辑器", args: ["gist", "edit", "abc123"], source: "管道" },
  { label: "gh api 字段写在参数里", args: ["api", "-X", "POST", "repos/o/r/issues", "-f", "title=干净"], source: "管道" },
])("标准 6：$label ，$source 里有密钥，放行但真 gh 的标准输入是空的", async ({ args, source }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, source);
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "" }] });
});

it.each<ArgsCase>([
  { label: "登录从标准输入读令牌", args: ["auth", "login", "--with-token"] },
  { label: "只读查询", args: ["pr", "list", "--limit", "3"] },
])("标准 6：$label ，标准输入照旧原样接过去", async ({ args }) => {
  const res = await fx.run(args, DIRTY_INPUT.密钥, "管道");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: DIRTY_INPUT.密钥 }] });
});

// ---------- 标准 8：平常的命令照旧 ----------

it.for<ArgsCase>([
  { label: "正文写在参数里", args: ["issue", "comment", "1", "--body", "干净"] },
  { label: "正文写在文件里", args: ["issue", "comment", "1", "--body-file", "clean.txt"] },
  { label: "只读查询", args: ["pr", "list"] },
  { label: "只看 gist create 的说明", args: ["gist", "create", "--help"] },
])("标准 8：$label ，标准输入一直不关也正常结束", async ({ args }, { signal }) => {
  const res = await fx.runWithOpenStdin(args, signal);
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: "没读" }] });
});

it("标准 8：没登记过的子命令，标准输入一直不关也马上拒绝", async ({ signal }) => {
  const res = await fx.runWithOpenStdin(["ssh-key", "add"], signal);
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 1, calls: [] });
});

it("标准 8：--body-file /dev/stdin 从重定向的文件读，现在能发的不许变成发空的", async () => {
  const args = ["issue", "comment", "1", "--body-file", "/dev/stdin"];
  const res = await fx.run(args, CLEAN_INPUT, "重定向的文件");
  expect({ code: res.code, calls: callsAsText(res) }).toEqual({ code: 0, calls: [{ args, stdin: CLEAN_INPUT }] });
});

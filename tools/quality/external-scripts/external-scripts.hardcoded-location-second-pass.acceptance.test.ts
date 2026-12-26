// #1708 第二次验收打回：改成「出现 python3 就拦」以后剩下的漏拦、退步和误报。全部在内存里跑，不联网、不起子进程。
import { expect, it } from "vitest";
import { createMemorySource, runCheck } from "./external-scripts.acceptance-test-fixture.ts";

async function flaggedLines(file: string, content: string): Promise<readonly number[]> {
  const { source } = createMemorySource({ files: { [file]: content } });
  const result = await runCheck(source);
  return [...new Set(result.violations.filter((v) => v.file === file).map((v) => v.line))];
}

it.each([
  String.raw`const SCRIPT = "set -e\npython3 tools/check.py";`,
  String.raw`const SCRIPT = "if true; then\n\tpython3 tools/check.py\nfi";`,
  "const SCRIPT = `cd ${dir}\\npython3 tools/check.py`;",
  String.raw`const SCRIPT = "# 说明\n exec python3 tools/check.py";`,
  String.raw`const DIRS = "/usr/bin\n/opt/homebrew/bin";`,
  String.raw`const NOTE = "见\n/home/demo-user/work/tool";`,
])("拼进代码的脚本用转义换行、制表符隔开时照拦：%s", async (line) => {
  expect(await flaggedLines("apps/server/src/adapters/sample.ts", `export {};\n${line}\n`)).toEqual([2]);
});

it.each(["tools/sample.sh", ".githooks/sample"])("%s 第一行 #! 指定用 python3 跑，不算注释，要拦", async (file) => {
  expect(await flaggedLines(file, "#!/usr/bin/env python3\nprint(1)\n")).toEqual([1]);
});

it("代码里拼出来的脚本，第一行 #! 指定用 python3 跑也要拦", async () => {
  const content = "export {};\nconst SCRIPT = `#!/usr/bin/env python3\nprint(1)\n`;\n";
  expect(await flaggedLines("apps/server/src/adapters/sample.ts", content)).toEqual([2]);
});

it.each(["// 见 /home/demo-user/work/tool", "/** 先跑 ~/bin/sample.sh */"])(
  "章程源码的注释里写主目录路径，原来就拦，不能变松：%s",
  async (line) => {
    expect(await flaggedLines("packages/charters/src/sample.ts", `export {};\n${line}\n`)).toEqual([2]);
  },
);

// 报错给的改法是「显式探测并给出提示」，#1703 也要求缺 python3 时说清楚；照着写得能过，别处直接调用仍要拦。
it.each([
  ["packages/host-runtime/src/paths/sample.ts", 'export const found = findExecutableOnPath("python3", pathText);'],
  ["packages/i18n/zh-CN/sample.ts", 'export const sample = { missing: "这台机器没装 python3，装好再试" };'],
])("照报错给的改法写不误报：%s", async (file, line) => {
  expect(await flaggedLines(file, `${line}\n`)).toEqual([]);
  expect(await flaggedLines("apps/server/src/sample.ts", 'spawnSync("python3", []);\n')).toEqual([1]);
});

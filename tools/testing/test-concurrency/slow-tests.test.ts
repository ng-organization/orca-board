// #1699 审查补的测试：文件块中间混进别的输出不许静默丢测试；同一遍运行不许算两次。
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { fakeConfigs, fakeSource, job, run, type FakeConfigs } from "./slow-tests.acceptance-helper.ts";
import { isDocsOnlyRun, parseVitestLog } from "./slow-tests-log.ts";
import { main } from "./slow-tests.ts";

const FILE_LINE = " ✓  unit  packages/sample/src/a.test.ts (2 tests) 900ms";
const FIRST = "   ✓ 前一条 400ms";
const SECOND = "   ✓ 贴线的那条 2900ms";

function logOf(...body: string[]): string {
  return [" RUN  v5.1.1 /sample", "", ...body, "", " Test Files  1 passed (1)", ""].join("\n");
}

function names(...body: string[]): string[] {
  return parseVitestLog(logOf(...body)).flatMap((file) => file.tests.map((entry) => entry.test));
}

describe("#1699 文件块中间混进别的输出", () => {
  it.each([
    { label: "没缩进的一行", noise: ["[verify:ios] close session warning: socket hang up"] },
    { label: "带缩进堆栈的报错", noise: ['DOMException [NotSupportedError]: Failed to load "x.css".', "    at load (file:///x.js:1:1)"] },
  ])("$label 略过，后面的测试照样认出", ({ noise }) => {
    expect(names(FILE_LINE, FIRST, ...noise, SECOND)).toEqual(["前一条", "贴线的那条"]);
  });

  it("stdout | 块结束这个文件，里面像测试的行不算，也不报错", () => {
    expect(names(FILE_LINE, FIRST, "stdout | packages/sample/src/a.test.ts > prints", "   ✓ 假结果 9000ms")).toEqual(["前一条"]);
  });

  it.each([
    { label: "杂行里带空行，测试行前面还有别的行", body: ["DOMException: x", "", "    at load (file:///x.js:1:1)", SECOND] },
    { label: "空行后的测试行直接接着下一个文件行", body: ["", SECOND, " ✓  unit  packages/sample/src/b.test.ts (1 test) 5ms"] },
  ])("测试行归不到哪个文件就报错：$label", ({ body }) => {
    expect(() => parseVitestLog(logOf(FILE_LINE, FIRST, ...body))).toThrow("归不到");
  });
});

describe("#1699 翻页时同一遍运行出现两次", () => {
  let configs: FakeConfigs;
  beforeEach(() => {
    configs = fakeConfigs();
  });
  afterEach(() => {
    configs.dispose();
  });

  it("按运行号只算一次", async () => {
    const first = run([job({ project: "unit", speed: 1 })]);
    const second = run([job({ project: "unit", speed: 1.5 })]);
    let out = "";

    const code = await main(["--json", "--config", configs.settings(), "--vitest-config", configs.vitestConfig()], {
      source: fakeSource([first, second, second], 2),
      stdout: (text) => {
        out += text;
      },
      stderr: () => undefined,
    });

    expect(code).toBe(0);
    expect(parseJson(out, z.object({ runsUsed: z.array(z.number()) })).runsUsed).toEqual([first.id, second.id]);
  });
});

describe("isDocsOnlyRun 只认开跑前的范围行", () => {
  it("开跑前出现 scope=docs： 判为纯文档，开跑后出现同样的行不算", () => {
    expect(isDocsOnlyRun("scope=docs：全是文档\n RUN  v5.1.1 /sample\n")).toBe(true);
    expect(isDocsOnlyRun(" RUN  v5.1.1 /sample\nscope=docs：测试自己打的字\n")).toBe(false);
  });
});

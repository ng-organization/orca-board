// #1208 验收预写：负责人留言二.3（怎么判）、二.4 手动跑法、二.7，和「怎么算成功」第 3 条。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IssueLookupOutcome } from "../stopgap-github.ts";
import { createAuditSandbox, day, linesAbout, markedScript, script, sg, snapshot, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const CLOSED: IssueLookupOutcome = { kind: "closed", title: "过渡脚本搬进产品" };
const filler = (count: number): readonly string[] => [...new Array<string>(count).keys()].map((index) => `echo ${String(index)}`);

let box: AuditSandbox;

beforeEach(async () => {
  box = await createAuditSandbox();
  await box.configure('directories = ["~/scripts"]');
});

afterEach(async () => {
  await box.cleanup();
});

describe("#1208 怎么算成功第 3 条、留言二.3：怎么判", () => {
  it("没记号的列出来，写明路径和「没有记号」；再跑一次还列", async () => {
    await box.write("scripts/plain.sh", script("echo hi"));
    for (const now of [day(0), day(1)]) {
      const result = await box.run({ now });
      expect(result.exitCode).toBe(0);
      expect(linesAbout(result.output, "scripts/plain.sh")).toEqual([expect.stringContaining("没有记号")]);
    }
  });

  it("记号有效的不列，第一次见到也不列；没变的一直不列", async () => {
    await box.write("scripts/marked.sh", markedScript(11, "echo hi"));
    const first = await box.run();
    expect(first.exitCode).toBe(0);
    expect(linesAbout(first.output, "scripts/marked.sh")).toEqual([]);
    await box.run({ weekly: true });
    expect(linesAbout((await box.run({ now: day(1) })).output, "scripts/marked.sh")).toEqual([]);
  });

  it.each([
    { name: "已关的单（埋错：把已关的单当有效）", outcome: CLOSED, reason: "#12 已关闭" },
    { name: "不存在的单", outcome: { kind: "not_found" }, reason: "#12 不存在" },
    { name: "PR", outcome: { kind: "pull_request", title: "某个 PR" }, reason: "#12 是 PR" },
    { name: "查不到的单", outcome: { kind: "error", reason: "HTTP 500" }, reason: "#12 没核到" },
  ] satisfies readonly { name: string; outcome: IssueLookupOutcome; reason: string }[])("记号指向$name：列出来，写「$reason」", async ({ outcome, reason }) => {
    await box.write("scripts/old.sh", markedScript(12, "echo hi"));
    const result = await box.run({ issues: { 12: outcome } });
    expect(linesAbout(result.output, "scripts/old.sh")).toEqual([expect.stringContaining(reason)]);
  });

  it("文件头是前 20 行：第 20 行的记号算，第 21 行的不算", async () => {
    await box.write("scripts/line20.sh", script(...filler(18), `# ${sg("(#11)")}`));
    await box.write("scripts/line21.sh", script(...filler(19), `# ${sg("(#11)")}`));
    const { output } = await box.run();
    expect(linesAbout(output, "scripts/line20.sh")).toEqual([]);
    expect(linesAbout(output, "scripts/line21.sh")).toEqual([expect.stringContaining("没有记号")]);
  });

  it("记号格式不对的照样列出来", async () => {
    await box.write("scripts/badmark.sh", script(`# ${sg("(11)")}`));
    expect(linesAbout((await box.run()).output, "scripts/badmark.sh")).toHaveLength(1);
  });

});

describe("#1208 怎么算成功第 3 条、留言二.3：跟上次每周检查的记录比", () => {
  it("多了几行、少了几行、行数没变只改内容，都写「改过」，记号有效也列", async () => {
    await box.write("scripts/grown.sh", markedScript(11, ...filler(5)));
    await box.write("scripts/shrunk.sh", markedScript(11, ...filler(5)));
    await box.write("scripts/edited.sh", markedScript(11, "echo before"));
    await box.run({ weekly: true });
    await box.write("scripts/grown.sh", markedScript(11, ...filler(8)));
    await box.write("scripts/shrunk.sh", markedScript(11, ...filler(3)));
    await box.write("scripts/edited.sh", markedScript(11, "echo after!"));
    const { output } = await box.run({ now: day(1) });
    expect(linesAbout(output, "scripts/grown.sh")).toEqual([expect.stringMatching(/改过.*多了?\s*3\s*行/u)]);
    expect(linesAbout(output, "scripts/shrunk.sh")).toEqual([expect.stringMatching(/改过.*少了?\s*2\s*行/u)]);
    expect(linesAbout(output, "scripts/edited.sh")).toEqual([expect.stringContaining("改过")]);
  });

  it("上次记录里没有的写「新增」；新增但记号有效的不列；几个原因都写在一起", async () => {
    await box.write("scripts/plain.sh", script("echo hi"));
    await box.run({ weekly: true });
    await box.write("scripts/fresh.sh", script("echo hi"));
    await box.write("scripts/freshmarked.sh", markedScript(11));
    await box.write("scripts/freshclosed.sh", markedScript(12));
    const { output } = await box.run({ now: day(1), issues: { 12: CLOSED } });
    expect(linesAbout(output, "scripts/fresh.sh")).toEqual([expect.stringMatching(/(?=.*新增)(?=.*没有记号)/u)]);
    expect(linesAbout(output, "scripts/freshclosed.sh")).toEqual([expect.stringMatching(/(?=.*新增)(?=.*#12 已关闭)/u)]);
    expect(linesAbout(output, "scripts/freshmarked.sh")).toEqual([]);
    expect(linesAbout(output, "scripts/plain.sh")).toEqual([expect.not.stringContaining("新增")]);
  });
});

describe("#1208 留言二.4：手动跑", () => {
  it("没有上次记录时写明「没有上次记录」，不把文件说成新增", async () => {
    await box.write("scripts/plain.sh", script("echo hi"));
    const { output } = await box.run();
    expect(output).toContain("没有上次记录");
    expect(output).not.toContain("新增");
  });

  it("不写任何文件：第一次跑、有记录以后跑都一样，跑两次「改过」都还在", async () => {
    await box.write("scripts/tool.sh", markedScript(11, "echo 1"));
    const untouched = await snapshot(box.root);
    await box.run();
    expect(await snapshot(box.root)).toEqual(untouched);

    await box.run({ weekly: true });
    await box.write("scripts/tool.sh", markedScript(11, "echo 1", "echo 2"));
    const recorded = await snapshot(box.root);
    const outputs = [(await box.run({ now: day(1) })).output, (await box.run({ now: day(2) })).output];
    expect(outputs.map((output) => linesAbout(output, "scripts/tool.sh"))).toEqual([
      [expect.stringContaining("改过")],
      [expect.stringContaining("改过")],
    ]);
    expect(await snapshot(box.root)).toEqual(recorded);
  });
});

it("#1208 留言二.7：查单子只带单号，没有记号的脚本不查", async () => {
  await box.write("scripts/plain.sh", script("echo hi"));
  await box.run();
  expect(box.queriedIssues).toEqual([]);
  await box.write("scripts/a.sh", markedScript(11));
  await box.write("scripts/b.sh", markedScript(12));
  await box.run();
  expect([...new Set(box.queriedIssues)].sort()).toEqual([11, 12]);
});

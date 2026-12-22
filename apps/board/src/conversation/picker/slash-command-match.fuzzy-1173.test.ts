import type { SlashCommand } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { filterSlashCommands, indexSlashCommands } from "./slash-command-match.ts";

// #1173 验收标准第 2 条（匹配这一层）：Claude 和 agy 共用的斜杠命令筛选是真模糊匹配——
// 词头、分词词头、跳字首字母缩写（/ch 命中 compact-handoff、/gwd 命中 grill-with-docs）、
// 词中连续片段（/pact 命中 compact-handoff）、简介（description）里的中英文关键词都能筛出目标；
// 排序分档：精确 > 词头 > 分词词头 > 跳字首字母缩写 / 词中连续片段 > 简介文字。
// 同一档里谁先谁后由工人定，这里只比不同档之间的先后。

const cmd = (name: string, description: string, builtin = false): SlashCommand => ({
  name,
  description,
  argumentHint: null,
  aliases: [],
  builtin,
});

const COMMANDS: readonly SlashCommand[] = [
  cmd("deploy-preview", "一键部署到预发环境"),
  cmd("grill-me", "Grill the user about a plan, one question at a time", true),
  cmd("compact-handoff", "把当前对话压缩成交接文档"),
  cmd("release-notes", "Prepare a handoff summary for the next shift"),
  cmd("secondhand", "Reuse old notes"),
  cmd("airplane-mode", "Work offline"),
  cmd("grill-with-docs", "Interview the owner against the project docs"),
  cmd("weekly-plan", "Lay out the week"),
  cmd("run-checks", "Run the lint suite"),
  cmd("planner", "Break work into steps"),
  cmd("check", "Look at the build"),
  cmd("handoff", "Write a short status note"),
  cmd("plan", "Think before acting", true),
  cmd("compact", "Free up context", true),
];

const INDEXED = indexSlashCommands(COMMANDS);

function names(query: string): readonly string[] {
  return filterSlashCommands(INDEXED, query).map((command) => command.name);
}

/** Asserts every listed name is in the result and they appear in this relative order. */
function expectOrdered(query: string, expected: readonly string[]): void {
  const got = names(query);
  for (const name of expected) {
    expect(got, `「/${query}」的结果里应有 ${name}，实际：${got.join(", ")}`).toContain(name);
  }
  for (let i = 1; i < expected.length; i += 1) {
    const before = expected[i - 1] ?? "";
    const after = expected[i] ?? "";
    expect(
      got.indexOf(before),
      `「/${query}」里 ${before} 应排在 ${after} 前面，实际：${got.join(", ")}`,
    ).toBeLessThan(got.indexOf(after));
  }
}

describe("#1173 验收第 2 条：真模糊搜索能筛出目标项", () => {
  it("词头 /hand 命中 handoff，分词词头 /hand 命中 compact-handoff", () => {
    expect(names("hand")).toEqual(expect.arrayContaining(["handoff", "compact-handoff"]));
  });

  it("跳字首字母缩写：/ch 命中 compact-handoff，/gwd 命中 grill-with-docs", () => {
    expect(names("ch")).toContain("compact-handoff");
    expect(names("gwd")).toContain("grill-with-docs");
    expect(names("GWD")).toContain("grill-with-docs");
  });

  it("词中连续片段：/pact 命中 compact-handoff（也命中 compact）", () => {
    expect(names("pact")).toEqual(expect.arrayContaining(["compact-handoff", "compact"]));
  });

  it("简介里的中文关键词（不在词首）：/压缩 命中 compact-handoff，/部署 命中 deploy-preview", () => {
    expect(names("压缩")).toContain("compact-handoff");
    expect(names("部署")).toContain("deploy-preview");
  });

  it("简介里的英文关键词：/handoff 命中名字里没有 handoff 的 release-notes", () => {
    expect(names("handoff")).toContain("release-notes");
  });

  it("对不上任何名字和简介的查询不出结果", () => {
    expect(names("zzzq")).toEqual([]);
  });
});

describe("#1173 验收第 2 条：精确 / 词头命中固定排在片段、缩写、简介命中之前", () => {
  it("/plan：精确 plan > 词头 planner > 分词词头 weekly-plan > 词中片段 airplane-mode > 简介 grill-me", () => {
    expectOrdered("plan", ["plan", "planner", "weekly-plan", "airplane-mode", "grill-me"]);
    expect(names("plan")[0]).toBe("plan");
  });

  it("/hand：词头 handoff > 分词词头 compact-handoff > 词中片段 secondhand > 简介 release-notes", () => {
    expectOrdered("hand", ["handoff", "compact-handoff", "secondhand", "release-notes"]);
    expect(names("hand")[0], "没有精确命中时，词头命中 handoff 排第一").toBe("handoff");
  });

  it("/ch：词头 check > 分词词头 run-checks > 跳字首字母缩写 compact-handoff", () => {
    expectOrdered("ch", ["check", "run-checks", "compact-handoff"]);
    expect(names("ch")[0], "没有精确命中时，词头命中 check 排第一").toBe("check");
  });

  it("/compact：精确 compact > 词头 compact-handoff", () => {
    expectOrdered("compact", ["compact", "compact-handoff"]);
    expect(names("compact")[0]).toBe("compact");
  });

  it("排序稳定：同一份清单换个先后再筛，各档之间的先后不变", () => {
    const reversed = indexSlashCommands([...COMMANDS].reverse());
    const got = filterSlashCommands(reversed, "plan").map((command) => command.name);
    const tierOrder = ["plan", "planner", "weekly-plan", "airplane-mode", "grill-me"];
    expect(tierOrder.map((name) => got.indexOf(name))).toEqual(
      [...tierOrder.map((name) => got.indexOf(name))].sort((a, b) => a - b),
    );
    expect(got[0]).toBe("plan");
  });
});

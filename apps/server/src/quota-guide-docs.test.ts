// 验收测试：#1021（#1014 子单 3）AC5 双语安装使用指南「看额度」一节。只读两份指南原文：
// 标题按 Markdown ATX 规则数（跳过代码块里以 # 开头的注释行），看中英两份是否各有这一节、层级与位置完全对齐，
// 以及这一节里有没有讲到 orca setup、orca doctor、Claude Code 的公开工具 claude-swap 与「暂时没有公开查询工具」的说明。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ZH_GUIDE = "docs/guide/zh-CN/index.md";
const EN_GUIDE = "docs/guide/en/index.md";
const ZH_TITLE = /看额度/u;
const EN_TITLE = /Viewing Quota/iu;

interface Heading {
  readonly level: number;
  readonly title: string;
  readonly line: number;
}

interface Guide {
  readonly lines: readonly string[];
  readonly headings: readonly Heading[];
}

function readGuide(path: string): Guide {
  const lines = readFileSync(resolve(REPO_ROOT, path), "utf8").split("\n");
  const headings: Heading[] = [];
  let fence: string | null = null;
  lines.forEach((raw, line) => {
    const fenceMark = /^ {0,3}(`{3,}|~{3,})/u.exec(raw)?.[1];
    if (fenceMark !== undefined) {
      if (fence === null) fence = fenceMark;
      else if (fenceMark[0] === fence[0] && fenceMark.length >= fence.length) fence = null;
      return;
    }
    const match = fence === null ? /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/u.exec(raw) : null;
    if (match?.[1] !== undefined) headings.push({ level: match[1].length, title: match[2] ?? "", line });
  });
  return { lines, headings };
}

/** 标题匹配 title 的那一节正文：从这个标题到下一个同级或更高级标题为止。 */
function sectionOf(guide: Guide, title: RegExp): { readonly heading: Heading | null; readonly body: string } {
  const index = guide.headings.findIndex((heading) => title.test(heading.title));
  const heading = guide.headings[index];
  if (heading === undefined) return { heading: null, body: "" };
  const next = guide.headings.slice(index + 1).find((later) => later.level <= heading.level);
  return { heading, body: guide.lines.slice(heading.line + 1, next?.line ?? guide.lines.length).join("\n") };
}

const zh = readGuide(ZH_GUIDE);
const en = readGuide(EN_GUIDE);

describe("#1021 AC5 双语指南「看额度」一节", () => {
  it("#1021 AC5：中文指南有「看额度」一节，英文指南有对应的 Viewing Quota 一节，两节标题层级相同、在各自标题序列里位置相同", () => {
    const zhSection = sectionOf(zh, ZH_TITLE);
    const enSection = sectionOf(en, EN_TITLE);
    expect(zhSection.heading, `${ZH_GUIDE} 有标题含「看额度」的一节`).not.toBeNull();
    expect(enSection.heading, `${EN_GUIDE} 有标题含 Viewing Quota 的一节`).not.toBeNull();
    expect(enSection.heading?.level, "两节标题层级相同").toBe(zhSection.heading?.level);
    expect(en.headings.findIndex((h) => EN_TITLE.test(h.title)), "两节在各自标题序列里排在同一个位置")
      .toBe(zh.headings.findIndex((h) => ZH_TITLE.test(h.title)));
  });

  it("#1021 AC5：中英两份指南的标题层级序列完全对齐（新增一节后两边仍一一对应）", () => {
    expect(en.headings.map((h) => h.level)).toEqual(zh.headings.map((h) => h.level));
  });

  it("#1021 AC5：「看额度」一节讲到 orca setup、orca doctor、claude-swap 与暂时没有公开查询工具的说明", () => {
    const body = sectionOf(zh, ZH_TITLE).body;
    for (const term of ["orca setup", "orca doctor", "claude-swap"]) expect(body, `中文一节提到 ${term}`).toContain(term);
    expect(body, "中文一节说明有的程序暂时没有公开的查询工具").toMatch(/(?:暂时|暂未|还)?没有公开的?查询工具|暂未有公开(?:的)?查询工具/u);
  });

  it("#1021 AC5：Viewing Quota 一节讲到 orca setup、orca doctor、claude-swap 与 no public query tool 的说明", () => {
    const body = sectionOf(en, EN_TITLE).body;
    for (const term of ["orca setup", "orca doctor", "claude-swap"]) expect(body, `英文一节提到 ${term}`).toContain(term);
    expect(body, "英文一节说明有的程序暂时没有公开的查询工具").toMatch(/no public (?:query )?tool/iu);
  });
});

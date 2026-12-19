// #218 验收预写：第 1–6 条（纯函数 checkDecisions：规则 1–5 与现有文件），另带第 8 条「基准上没有文件」的纯函数一例。
// 夹具以真的 docs/decisions.md 为底：现有标注（第 12、27、41、43 条）原文从真文件里取；
// 新条编号接在真文件最后一条后面（N1、N2），清单以后加条也不用改测试。只断言到「哪一条 / 哪一行、哪条规则、改法非空」。
// #753（check-adjustment）改第 3 条：「同意推荐」也能取代旧条，被取代的旧条照样按规则 4、5 查标注。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { checkDecisions } from "./decisions-format.ts";

type Violation = ReturnType<typeof checkDecisions>[number];

const REAL = readFileSync(resolve(import.meta.dirname, "../../../docs/decisions.md"), "utf8");
const ENTRY_RE = /^(\d+)\. /u;
const ANNOTATION_RE = /^(\d+\. )（([^）]*)）/u;
const DATE = "2026-12-09";
const BODY = "验收夹具里新加的一条决定。";

function entryNumbers(text: string): number[] {
  return text.split("\n").flatMap((line) => {
    const match = ENTRY_RE.exec(line);
    return match === null ? [] : [Number(match[1])];
  });
}

const LAST = Math.max(...entryNumbers(REAL));
const N1 = LAST + 1;
const N2 = LAST + 2;

function tagged(n: number, tag: string, body: string = BODY): string {
  return `${String(n)}. ${DATE}［${tag}］：${body}`;
}

function seg(k: number): string {
  return `已被第 ${String(k)} 条改写`;
}

function lineIndex(text: string, n: number): number {
  const index = text.split("\n").findIndex((line) => line.startsWith(`${String(n)}. `));
  if (index < 0) throw new Error(`夹具里找不到第 ${String(n)} 条`);
  return index;
}

function entryLine(text: string, n: number): string {
  return text.split("\n")[lineIndex(text, n)] ?? "";
}

function mapEntry(text: string, n: number, change: (line: string) => string): string {
  const lines = text.split("\n");
  const index = lineIndex(text, n);
  lines[index] = change(lines[index] ?? "");
  return lines.join("\n");
}

function removeEntry(text: string, n: number): string {
  const lines = text.split("\n");
  lines.splice(lineIndex(text, n), 1);
  return lines.join("\n");
}

function append(text: string, ...lines: readonly string[]): string {
  return `${text}${lines.join("\n")}\n`;
}

function keepBelow(text: string, limit: number): string {
  return text
    .split("\n")
    .filter((line) => {
      const match = ENTRY_RE.exec(line);
      return match === null || Number(match[1]) < limit;
    })
    .join("\n");
}

function lastLineNumber(text: string): number {
  return text.split("\n").length - 1;
}

function hasAnnotation(line: string): boolean {
  return ANNOTATION_RE.test(line);
}

// 加一段标注：没有标注的加一对「（…）」，已有的在末尾加「；…」，原有的段一字不动。
function annotate(line: string, segment: string): string {
  const match = ANNOTATION_RE.exec(line);
  if (match === null) {
    const prefix = ENTRY_RE.exec(line)?.[0] ?? "";
    return `${prefix}（${segment}）${line.slice(prefix.length)}`;
  }
  const [whole, prefix = "", inner = ""] = match;
  return `${prefix}（${inner}；${segment}）${line.slice(whole.length)}`;
}

function dropLastSegment(line: string): string {
  const match = ANNOTATION_RE.exec(line);
  if (match === null) throw new Error("夹具：这一条没有标注");
  const [whole, prefix = "", inner = ""] = match;
  const cut = inner.lastIndexOf("；");
  if (cut < 0) throw new Error("夹具：这一条的标注只有一段");
  return `${prefix}（${inner.slice(0, cut)}）${line.slice(whole.length)}`;
}

function changeOneChar(line: string): string {
  const at = line.length - 2;
  const next = line[at] === "甲" ? "乙" : "甲";
  return `${line.slice(0, at)}${next}${line.slice(at + 1)}`;
}

interface Where {
  readonly entries?: readonly number[];
  readonly line?: number;
}

// 判一组违规：报了该报的那条规则（在该在的那一条或那一行），并且每个违规都写了哪里不对和改法；对就返回 "ok"。
function verdict(result: readonly Violation[], rule: Violation["rule"], where: Where): string {
  const hit = result.some(
    (v) => v.rule === rule && ((v.entry !== null && (where.entries ?? []).includes(v.entry)) || v.line === where.line),
  );
  if (!hit) return `应报规则 ${String(rule)}（位置 ${JSON.stringify(where)}），实际：${JSON.stringify(result)}`;
  const blank = result.filter((v) => v.fix.trim() === "" || v.message.trim() === "");
  return blank.length === 0 ? "ok" : `这些违规没写哪里不对或改法：${JSON.stringify(blank)}`;
}

function check(base: string | null, head: string): readonly Violation[] {
  return checkDecisions({ base, head });
}

const PLAIN = entryNumbers(REAL).find((n) => n < 66 && !hasAnnotation(entryLine(REAL, n))) ?? 1;

// ---- 第 1 条：规则 1（编号连续、开头的标签格式、条目区每行都是条目）----

it("第 1 条（规则 1）失败：新条没有标签，报在这一条", () => {
  const head = append(REAL, `${String(N1)}. ${DATE}：${BODY}`);
  expect(verdict(check(REAL, head), 1, { entries: [N1] })).toBe("ok");
});

it.each(["对接定", "交办人定"])("第 1 条（规则 1）失败：来源写成别的词「%s」", (source) => {
  const head = append(REAL, tagged(N1, `${source}｜不取代`));
  expect(verdict(check(REAL, head), 1, { entries: [N1] })).toBe("ok");
});

it.each(["改写第 12 条", "取代第12条", "取代第 12，45 条"])("第 1 条（规则 1）失败：取代关系写成别的样子「%s」", (relation) => {
  const head = append(REAL, tagged(N1, `交办人打字｜${relation}`));
  expect(verdict(check(REAL, head), 1, { entries: [N1] })).toBe("ok");
});

it("第 1 条（规则 1）失败：跳号（第 65 条后面直接第 67 条）", () => {
  const upTo65 = keepBelow(REAL, 66);
  const head = append(upTo65, tagged(67, "交办人打字｜不取代"));
  expect(verdict(check(upTo65, head), 1, { entries: [66, 67], line: lineIndex(head, 67) + 1 })).toBe("ok");
});

it("第 1 条（规则 1）失败：重号", () => {
  const head = append(REAL, tagged(N1, "交办人打字｜不取代"), tagged(N1, "交办人打字｜不取代", "另一条用了同一个编号。"));
  expect(verdict(check(REAL, head), 1, { entries: [N1], line: lastLineNumber(head) })).toBe("ok");
});

it("第 1 条（规则 1）失败：条目区夹了一行别的文字，报第几行", () => {
  const lines = REAL.split("\n");
  const at = lineIndex(REAL, 30) + 1;
  lines.splice(at, 0, "这一行夹在条目中间，不是条目。");
  expect(verdict(check(REAL, lines.join("\n")), 1, { line: at + 1 })).toBe("ok");
});

it("第 1 条（规则 1）失败：一条拆成两行", () => {
  const head = append(REAL, tagged(N1, "交办人打字｜不取代", "第一句写在这一行。"), "第二句接到了下一行。");
  expect(verdict(check(REAL, head), 1, { entries: [N1], line: lastLineNumber(head) })).toBe("ok");
});

it("第 1 条（规则 1）通过：带「交办人打字｜不取代」标签的新条", () => {
  expect(check(REAL, append(REAL, tagged(N1, "交办人打字｜不取代")))).toEqual([]);
});

it("第 1 条（规则 1）通过：取代第 12、45 条，两条同时加了标注", () => {
  const annotated = mapEntry(mapEntry(REAL, 12, (l) => annotate(l, seg(N1))), 45, (l) => annotate(l, seg(N1)));
  expect(check(REAL, append(annotated, tagged(N1, "交办人打字｜取代第 12、45 条")))).toEqual([]);
});

it("第 1 条（规则 1）通过：第 66 条以后被取代、开头带了标注的条目", () => {
  const base = append(REAL, tagged(N1, "交办人打字｜不取代"));
  const head = append(mapEntry(base, N1, (l) => annotate(l, seg(N2))), tagged(N2, `交办人打字｜取代第 ${String(N1)} 条`));
  expect(check(base, head)).toEqual([]);
});

// ---- 第 2 条：规则 2（正文不超过两个句号、不超过 250 字）----

function withBody(body: string): readonly Violation[] {
  return checkDecisions({ base: REAL, head: append(REAL, tagged(N1, "交办人打字｜不取代", body)) });
}

it("第 2 条（规则 2）失败：正文 3 个句号", () => {
  expect(verdict(withBody("第一句。第二句。第三句。"), 2, { entries: [N1] })).toBe("ok");
});

it("第 2 条（规则 2）失败：正文 251 字", () => {
  expect(verdict(withBody(`${"字".repeat(250)}。`), 2, { entries: [N1] })).toBe("ok");
});

it("第 2 条（规则 2）通过：正文正好 2 个句号", () => {
  expect(withBody("第一句。第二句。")).toEqual([]);
});

it("第 2 条（规则 2）通过：正文正好 250 字", () => {
  expect(withBody(`${"字".repeat(249)}。`)).toEqual([]);
});

it("第 2 条（规则 2）通过：字数按 Unicode 字符数算，含一个扩展区汉字的正文正好 250 字", () => {
  expect(withBody(`𠀀${"字".repeat(248)}。`)).toEqual([]);
});

// ---- 第 3 条：规则 3（#753 起同意推荐也能取代旧条；被取代的旧条照样要带标注，规则 4、5 照查）----

function recommendSupersedes(...targets: readonly number[]): string {
  return tagged(N1, `同意推荐｜取代第 ${targets.map(String).join("、")} 条`);
}

function rule3Violations(result: readonly Violation[]): readonly Violation[] {
  return result.filter((v) => v.rule === 3);
}

it("第 3 条（规则 3）通过：［同意推荐｜取代第 12 条］，第 12 条末尾加了「；已被第 N 条改写」", () => {
  const head = append(mapEntry(REAL, 12, (l) => annotate(l, seg(N1))), recommendSupersedes(12));
  expect(check(REAL, head)).toEqual([]);
});

it("第 3 条（规则 3）通过：［同意推荐｜取代第 12、45 条］，两条同时加了标注", () => {
  const annotated = mapEntry(mapEntry(REAL, 12, (l) => annotate(l, seg(N1))), 45, (l) => annotate(l, seg(N1)));
  expect(check(REAL, append(annotated, recommendSupersedes(12, 45)))).toEqual([]);
});

it("第 3 条（规则 3）通过：［同意推荐｜取代］没标注的旧条，旧条加了「（已被第 N 条改写）」", () => {
  expect(hasAnnotation(entryLine(REAL, PLAIN))).toBe(false);
  const head = append(mapEntry(REAL, PLAIN, (l) => annotate(l, seg(N1))), recommendSupersedes(PLAIN));
  expect(check(REAL, head)).toEqual([]);
});

it("第 3 条（规则 3）通过：［同意推荐｜不取代］", () => {
  expect(check(REAL, append(REAL, tagged(N1, "同意推荐｜不取代")))).toEqual([]);
});

it("第 3 条（规则 5）失败：［同意推荐｜取代第 41 条］，第 41 条没加标注（不报规则 3）", () => {
  const result = check(REAL, append(REAL, recommendSupersedes(41)));
  expect(verdict(result, 5, { entries: [N1, 41] })).toBe("ok");
  expect(rule3Violations(result)).toEqual([]);
});

it("第 3 条（规则 5）失败：［同意推荐｜取代第 12、45 条］，只给第 12 条加了标注、第 45 条没加（不报规则 3）", () => {
  const head = append(mapEntry(REAL, 12, (l) => annotate(l, seg(N1))), recommendSupersedes(12, 45));
  const result = check(REAL, head);
  expect(verdict(result, 5, { entries: [N1, 45] })).toBe("ok");
  expect(rule3Violations(result)).toEqual([]);
});

it("第 3 条（规则 5）失败：［同意推荐｜取代］一条不存在的（不报规则 3）", () => {
  const result = check(REAL, append(REAL, recommendSupersedes(999)));
  expect(verdict(result, 5, { entries: [N1] })).toBe("ok");
  expect(rule3Violations(result)).toEqual([]);
});

it.each([
  { which: "自己", lines: [annotate(recommendSupersedes(N1), seg(N1))] },
  { which: "后面的一条", lines: [recommendSupersedes(N2), annotate(tagged(N2, "交办人打字｜不取代"), seg(N1))] },
])("第 3 条（规则 5）失败：［同意推荐｜取代］编号不小于自己的（$which，对方已带标注；不报规则 3）", ({ lines }) => {
  const result = check(REAL, append(REAL, ...lines));
  expect(verdict(result, 5, { entries: [N1] })).toBe("ok");
  expect(rule3Violations(result)).toEqual([]);
});

it("第 3 条（规则 4）失败：［同意推荐｜取代］旧条，加标注的同时改了旧条正文（不报规则 3）", () => {
  const annotated = mapEntry(REAL, PLAIN, (l) => changeOneChar(annotate(l, seg(N1))));
  const result = check(REAL, append(annotated, recommendSupersedes(PLAIN)));
  expect(verdict(result, 4, { entries: [PLAIN] })).toBe("ok");
  expect(rule3Violations(result)).toEqual([]);
});

it("第 3 条（规则 4）失败：［同意推荐｜取代第 12 条］，第 12 条删掉一段原有标注再加新标注（不报规则 3）", () => {
  const head = append(mapEntry(REAL, 12, (l) => annotate(dropLastSegment(l), seg(N1))), recommendSupersedes(12));
  const result = check(REAL, head);
  expect(verdict(result, 4, { entries: [12] })).toBe("ok");
  expect(rule3Violations(result)).toEqual([]);
});

// ---- 第 4 条：规则 4（旧条不删不改，只许加标注）----

it("第 4 条（规则 4）失败：删掉第 66 条以前的一条（第 30 条）", () => {
  expect(verdict(check(REAL, removeEntry(REAL, 30)), 4, { entries: [30] })).toBe("ok");
});

it("第 4 条（规则 4）失败：删掉第 66 条以后的一条（第 66 条）", () => {
  expect(verdict(check(REAL, removeEntry(REAL, 66)), 4, { entries: [66] })).toBe("ok");
});

it("第 4 条（规则 4）失败：旧条目改了一个字", () => {
  expect(verdict(check(REAL, mapEntry(REAL, 3, changeOneChar)), 4, { entries: [3] })).toBe("ok");
});

it("第 4 条（规则 4）失败：加标注的同时改了正文", () => {
  const annotated = mapEntry(REAL, PLAIN, (l) => changeOneChar(annotate(l, seg(N1))));
  const head = append(annotated, tagged(N1, `交办人打字｜取代第 ${String(PLAIN)} 条`));
  expect(verdict(check(REAL, head), 4, { entries: [PLAIN] })).toBe("ok");
});

it("第 4 条（规则 4）失败：加的标注里的 K 没有取代这一条", () => {
  const head = append(mapEntry(REAL, PLAIN, (l) => annotate(l, seg(N1))), tagged(N1, "交办人打字｜不取代"));
  expect(verdict(check(REAL, head), 4, { entries: [PLAIN] })).toBe("ok");
});

it("第 4 条（规则 4）失败：删掉第 12 条原有标注里的一段", () => {
  expect(verdict(check(REAL, mapEntry(REAL, 12, dropLastSegment)), 4, { entries: [12] })).toBe("ok");
});

it("第 4 条（规则 4）失败：拿基准里已有的第 K 条，给被它取代的第 M 条再追加一段标注", () => {
  const base = append(
    mapEntry(REAL, 41, (l) => annotate(l, `「凭证放请求头」${seg(N1)}`)),
    tagged(N1, "交办人打字｜取代第 41 条"),
  );
  expect(check(REAL, base)).toEqual([]);
  const head = mapEntry(base, 41, (l) => annotate(l, `「状态说明不落库不进日志」${seg(N1)}`));
  expect(verdict(check(base, head), 4, { entries: [41] })).toBe("ok");
});

it("第 4 条（规则 4）通过：没标注的旧条加「（已被第 N 条改写）」，第 N 条写了取代它", () => {
  expect(hasAnnotation(entryLine(REAL, PLAIN))).toBe(false);
  const head = append(mapEntry(REAL, PLAIN, (l) => annotate(l, seg(N1))), tagged(N1, `交办人打字｜取代第 ${String(PLAIN)} 条`));
  expect(check(REAL, head)).toEqual([]);
});

it.each([
  { n: 12, form: "两段带说明的标注" },
  { n: 27, form: "以「改写为挪到第二版」结尾的旧标注，原样保留" },
  { n: 43, form: "不带说明的「（已被第 44 条改写）」" },
])("第 4 条（规则 4）通过：已有标注的第 $n 条（$form）末尾加「；已被第 N 条改写」", ({ n }) => {
  expect(hasAnnotation(entryLine(REAL, n))).toBe(true);
  const head = append(mapEntry(REAL, n, (l) => annotate(l, seg(N1))), tagged(N1, `交办人打字｜取代第 ${String(n)} 条`));
  expect(check(REAL, head)).toEqual([]);
});

it("第 4 条（规则 4）通过：只改开头的说明文字", () => {
  const lines = REAL.split("\n");
  lines[0] = `${lines[0] ?? ""}（说明改过）`;
  lines[2] = `${lines[2] ?? ""}开头说明多写了一句。`;
  expect(check(REAL, lines.join("\n"))).toEqual([]);
});

// ---- 第 5 条：规则 5（取代第 M 条的，第 M 条开头要有本条的标注）----

it("第 5 条（规则 5）失败：新条写了取代第 41 条，第 41 条没加标注", () => {
  const head = append(REAL, tagged(N1, "交办人打字｜取代第 41 条"));
  expect(verdict(check(REAL, head), 5, { entries: [N1, 41] })).toBe("ok");
});

it("第 5 条（规则 5）失败：取代一条不存在的", () => {
  const head = append(REAL, tagged(N1, "交办人打字｜取代第 999 条"));
  expect(verdict(check(REAL, head), 5, { entries: [N1] })).toBe("ok");
});

it.each([
  { which: "自己", lines: [annotate(tagged(N1, `交办人打字｜取代第 ${String(N1)} 条`), seg(N1))] },
  {
    which: "后面的一条",
    lines: [tagged(N1, `交办人打字｜取代第 ${String(N2)} 条`), annotate(tagged(N2, "交办人打字｜不取代"), seg(N1))],
  },
])("第 5 条（规则 5）失败：取代编号不小于自己的（$which，对方已带标注）", ({ lines }) => {
  expect(verdict(check(REAL, append(REAL, ...lines)), 5, { entries: [N1] })).toBe("ok");
});

it("第 5 条（规则 5）通过：同一个改动里两边都改了（第 41 条加一段带说明的标注）", () => {
  const annotated = mapEntry(REAL, 41, (l) => annotate(l, `「状态说明不落库不进日志」${seg(N1)}`));
  expect(check(REAL, append(annotated, tagged(N1, "交办人打字｜取代第 41 条")))).toEqual([]);
});

// ---- 第 6 条：现有文件；第 8 条：基准上没有这个文件 ----

it("第 6 条：主干现在的 docs/decisions.md 自己跟自己比，通过", () => {
  expect(check(REAL, REAL)).toEqual([]);
});

it("第 6 条：以去掉第 66 条（及以后各条）的版本为基准、现在的文件为改动后，通过", () => {
  expect(entryNumbers(REAL)).toContain(66);
  expect(check(keepBelow(REAL, 66), REAL)).toEqual([]);
});

it("第 8 条：基准上没有这个文件（base 为 null）时规则 4 不管，改过旧条的现在的文件也通过", () => {
  expect(check(null, mapEntry(REAL, 3, changeOneChar))).toEqual([]);
});

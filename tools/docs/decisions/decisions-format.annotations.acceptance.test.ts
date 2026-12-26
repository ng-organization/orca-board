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

function supersedes(k: number, ...targets: readonly number[]): string {
  return tagged(k, `交办人打字｜取代第 ${targets.map(String).join("、")} 条`);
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

function hasAnnotation(line: string): boolean {
  return ANNOTATION_RE.test(line);
}

function annotate(line: string, segment: string): string {
  const match = ANNOTATION_RE.exec(line);
  if (match === null) {
    const prefix = ENTRY_RE.exec(line)?.[0] ?? "";
    return `${prefix}（${segment}）${line.slice(prefix.length)}`;
  }
  const [whole, prefix = "", inner = ""] = match;
  return `${prefix}（${inner}；${segment}）${line.slice(whole.length)}`;
}

function annotateEntry(text: string, n: number, ...segments: readonly string[]): string {
  const lines = text.split("\n");
  const index = lineIndex(text, n);
  lines[index] = segments.reduce((line, segment) => annotate(line, segment), lines[index] ?? "");
  return lines.join("\n");
}

function append(text: string, ...lines: readonly string[]): string {
  return `${text}${lines.join("\n")}\n`;
}

function check(base: string | null, head: string): readonly Violation[] {
  return checkDecisions({ base, head });
}

function verdict(result: readonly Violation[], rule: Violation["rule"], entries: readonly number[]): string {
  const hit = result.find((v) => v.rule === rule && v.entry !== null && entries.includes(v.entry));
  if (hit === undefined) {
    return `应在第 ${entries.map(String).join(" 或 ")} 条上报规则 ${String(rule)}，实际：${JSON.stringify(result)}`;
  }
  return hit.fix.trim() === "" ? `报了但没写怎么改：${JSON.stringify(hit)}` : "ok";
}

const PLAIN = entryNumbers(REAL).find((n) => n < 66 && !hasAnnotation(entryLine(REAL, n))) ?? 1;


function example1(n: number, segment: string, ...extra: readonly string[]): readonly Violation[] {
  return check(REAL, append(annotateEntry(REAL, n, segment), supersedes(N1, n), ...extra));
}

it("#232 成功 1：例 1 原样（已有标注的第 12 条末尾追加「已被第 30 条改写，已被第 N1 条改写」，第 N1 条取代第 12 条）报规则 4，报在第 12 条", () => {
  expect(hasAnnotation(entryLine(REAL, 12))).toBe(true);
  expect(verdict(example1(12, `${seg(30)}，${seg(N1)}`), 4, [12])).toBe("ok");
});

it("#232 成功 1：例 1 原样（没标注的旧条新加「（已被第 30 条改写，已被第 N1 条改写）」，第 N1 条取代它）报规则 4，报在这一条", () => {
  expect(hasAnnotation(entryLine(REAL, PLAIN))).toBe(false);
  expect(verdict(example1(PLAIN, `${seg(30)}，${seg(N1)}`), 4, [PLAIN])).toBe("ok");
});

it.each([
  { how: "顿号分隔", prefix: `${seg(30)}、` },
  { how: "半角逗号分隔", prefix: `${seg(30)},` },
  { how: "半角分号分隔", prefix: `${seg(30)};` },
  { how: "句号分隔", prefix: `${seg(30)}。` },
  { how: "空格分隔", prefix: `${seg(30)} ` },
  { how: "不带分隔", prefix: seg(30) },
  { how: "条号不带空格", prefix: "已被第30条改写，" },
  { how: "条号写成汉字", prefix: "已被第三十条改写，" },
  { how: "换个说法提第 30 条", prefix: "第 30 条也改过这句，" },
  { how: "「…」说明后面再夹一句第 30 条", prefix: `「每做完一段」${seg(30)}，` },
])("#232 成功 1：例 1 变体（第 12 条新加段的前缀$how：「$prefix」）报规则 4，报在第 12 条", ({ prefix }) => {
  expect(verdict(example1(12, `${prefix}${seg(N1)}`), 4, [12])).toBe("ok");
});

it("#232 成功 1：例 1 变体（前缀夹的是本次新加、但标签不取代第 12 条的第 N2 条）报规则 4，报在第 12 条", () => {
  const result = example1(12, `${seg(N2)}，${seg(N1)}`, tagged(N2, "交办人打字｜不取代"));
  expect(verdict(result, 4, [12])).toBe("ok");
});


function newEntryWithAnnotation(n: number, segment: string, tag: string = "交办人打字｜不取代"): string {
  return annotate(tagged(n, tag), segment);
}

it("#232 成功 1：例 2 原样（新条第 N1 条开头带「（已被第 12 条改写）」，标签不取代）报规则 5，报在第 N1 条", () => {
  const head = append(REAL, newEntryWithAnnotation(N1, seg(12)));
  expect(verdict(check(REAL, head), 5, [N1])).toBe("ok");
});

it.each([
  { how: "带「…」说明", segment: `「交办人不用它」${seg(12)}` },
  { how: "指向带标签、不取代它的第 66 条", segment: seg(66) },
  { how: "指向不存在的第 999 条", segment: seg(999) },
])("#232 成功 1：例 2 变体（新条第 N1 条开头的标注$how）报规则 5，报在第 N1 条", ({ segment }) => {
  const head = append(REAL, newEntryWithAnnotation(N1, segment));
  expect(verdict(check(REAL, head), 5, [N1])).toBe("ok");
});

it("#232 成功 1：例 2 变体（新条第 N1 条标注「已被第 N2 条改写」，同时新加的第 N2 条标签不取代第 N1 条）报规则 5", () => {
  const head = append(REAL, newEntryWithAnnotation(N1, seg(N2)), tagged(N2, "交办人打字｜不取代"));
  expect(verdict(check(REAL, head), 5, [N1, N2])).toBe("ok");
});


it("#232 成功 1：照样通过①（主干的 docs/decisions.md 原样作基准和改动后）零违规", () => {
  for (const n of [12, 27, 37, 41, 43]) expect(hasAnnotation(entryLine(REAL, n))).toBe(true);
  expect(check(REAL, REAL)).toEqual([]);
});

it("#232 成功 1：照样通过①（基准上没有这个文件，改动后是主干的 docs/decisions.md）零违规", () => {
  expect(check(null, REAL)).toEqual([]);
});

it.each([
  { n: 12, form: "第 12 条那种「「…」已被第 K 条改写」，说明里带逗号", segment: `「每做完一段，在专门的测试项目里跑通」${seg(N1)}` },
  { n: 27, form: "第 12 条那种「「…」已被第 K 条改写」", segment: `「每个人在自己的机器上装一套」${seg(N1)}` },
  { n: 37, form: "第 37 条那种「「…」已被第 K 条改写」", segment: `「按所在的 git 仓库自动归项目」${seg(N1)}` },
  { n: 41, form: "第 37 条那种「「…」已被第 K 条改写」，说明里带段号", segment: `「第 1 段的技术做法」${seg(N1)}` },
  { n: 43, form: "第 43 条那种「已被第 K 条改写」", segment: seg(N1) },
  { n: 12, form: "第 43 条那种「已被第 K 条改写」", segment: seg(N1) },
  { n: 66, form: "第 12 条那种「「…」已被第 K 条改写」", segment: `「新条先给交办人读回一行再记」${seg(N1)}` },
])("#232 成功 1：照样通过②（已有标注的第 $n 条末尾用「；」追加 $form，第 N1 条取代它）零违规", ({ n, segment }) => {
  expect(check(REAL, append(annotateEntry(REAL, n, segment), supersedes(N1, n)))).toEqual([]);
});

it.each([
  { form: "第 12 条那种「「…」已被第 K 条改写」", segment: `「这一条整条」${seg(N1)}` },
  { form: "第 43 条那种「已被第 K 条改写」", segment: seg(N1) },
])("#232 成功 1：照样通过②（没标注的旧条新加 $form，第 N1 条取代它）零违规", ({ segment }) => {
  expect(hasAnnotation(entryLine(REAL, PLAIN))).toBe(false);
  expect(check(REAL, append(annotateEntry(REAL, PLAIN, segment), supersedes(N1, PLAIN)))).toEqual([]);
});

it("#232 成功 1：照样通过②（第 N1 条取代第 12、43 条，两条各追加一种标注）零违规", () => {
  const annotated = annotateEntry(annotateEntry(REAL, 12, `「每做完一段」${seg(N1)}`), 43, seg(N1));
  expect(check(REAL, append(annotated, supersedes(N1, 12, 43)))).toEqual([]);
});

it("#232 成功 1：照样通过②（第 N1 条取代第 37 条、第 N2 条取代第 41 条，各自加标注）零违规", () => {
  const annotated = annotateEntry(annotateEntry(REAL, 37, `「干完了」${seg(N1)}`), 41, seg(N2));
  expect(check(REAL, append(annotated, supersedes(N1, 37), supersedes(N2, 41)))).toEqual([]);
});

it("#232 成功 1：照样通过②（第 12 条一次追加两段，分别被同时新加的第 N1、N2 条取代）零违规", () => {
  const annotated = annotateEntry(REAL, 12, `「每做完一段」${seg(N1)}`, seg(N2));
  expect(check(REAL, append(annotated, supersedes(N1, 12), supersedes(N2, 12)))).toEqual([]);
});

it("#232 成功 1：照样通过②（同时新加的第 N1 条带「已被第 N2 条改写」，第 N2 条确实取代第 N1 条）零违规", () => {
  const head = append(REAL, newEntryWithAnnotation(N1, seg(N2)), supersedes(N2, N1));
  expect(check(REAL, head)).toEqual([]);
});

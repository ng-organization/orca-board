import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { asList, assertionMessages, isFnNode, parseProgram, testCalls, type TestCall } from "./board-mobile-quote-ready-ast-test-fixture.ts";

// #835 验收测试（静态，不起子进程）：修偶发失败不准削弱 board-mobile-quote.e2e.test.ts（ADR 0004）——
// 3 条验收测试都在、不跳过不改超时，触屏两条仍用 hasTouch 上下文并 tap，桌面一条仍是鼠标选字并对照选区末行位置，
// 改前已有的每条断言（按断言消息认，插值记成「…」）一条不少；新增等待或断言不受限。
// 打开对话后等会话内容的竞态守卫见同目录 board-mobile-quote-ready-guard.test.ts。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const QUOTE_E2E_PATH = join(SERVER_SRC_DIR, "board-mobile-quote.e2e.test.ts");
const U19_FIXTURE_PATH = join(SERVER_SRC_DIR, "board-u19-test-fixture.ts");

interface BaselineTest { readonly prefix: string; readonly touch: boolean; readonly messages: readonly string[] }

const BASELINE_TESTS: readonly BaselineTest[] = [
  {
    prefix: "#736 验收 1", touch: true,
    messages: [
      "前提：触屏手机上下文里 (pointer: coarse) 为真", "前提：靠上的选区仍在", "前提：第一处选区靠近屏幕上部", "前提：第二处选区明显比第一处靠下",
      "引用按钮位置固定，不随选区上下漂移（…px → …px）", "轻触引用后引用按钮收起", "输入框上方的引用条里是刚才选中的字",
      "整个页面零横向溢出（scrollWidth … / innerWidth …）", "选区清空后引用按钮消失",
    ],
  },
  { prefix: "#736 验收 2", touch: true, messages: ["前提：触屏手机上下文里 (pointer: coarse) 为真", "轻触代码块「引用」后输入框上方的引用条含代码内容"] },
  {
    prefix: "#736 验收 3", touch: false,
    messages: [
      "前提：桌面鼠标上下文里 (pointer: coarse) 为假", "前提：选区跨多行", "前提：选区离输入框够远", "桌面：按钮顶边 …px 贴着选区末行底边 …px 下方",
      "桌面：按钮左沿 …px 贴近末行右端 …px", "桌面：按钮在输入框上方远处，不是贴着输入框的固定条", "桌面点引用后输入框上方的引用条里是选中的字",
    ],
  },
];
// 测试体外（触屏固定条几何检查、按钮停稳等待）的断言。
const BASELINE_HELPER_MESSAGES: readonly string[] = [
  "引用按钮出现后停稳", "…：触屏引用按钮顶边 …px 应在消息滚动区可视中线 …px 以下（固定在输入框上方，不贴着选区）", "…：引用按钮底边 …px 在输入框顶边 …px 上方",
  "…：引用按钮紧贴输入区上方（底边不高于输入区顶边 …px 以上 32px）", "…：引用按钮完全在消息滚动区（底边 …px）外面", "…：量按钮时选区仍在",
  "…：引用按钮不与选区矩形重叠", "…：引用按钮横向不出屏", "…：引用按钮在底部安全区上方",
];

function missingMessages(have: readonly string[], want: readonly string[]): readonly string[] {
  const left = [...have];
  return want.filter((m) => { const i = left.indexOf(m); if (i >= 0) left.splice(i, 1); return i < 0; });
}

function checkTestShape(t: TestCall): readonly string[] {
  const args = asList(t.node["arguments"]);
  return [
    ...(t.modifiers.length > 0 ? [`「${t.title}」用了 .${t.modifiers.join(".")}`] : []),
    ...(args.some((a) => a.type === "ObjectExpression") || (args[2] !== undefined && !isFnNode(args[2])) ? [`「${t.title}」传了自定义选项或超时`] : []),
  ];
}

function checkBaselineTest(src: string, tests: readonly TestCall[], want: BaselineTest): readonly string[] {
  const hits = tests.filter((t) => t.title.startsWith(want.prefix));
  const t = hits.length === 1 ? hits[0] : undefined;
  if (t === undefined) return [`应恰有 1 条「${want.prefix}」测试，实有 ${String(hits.length)} 条`];
  const code = src.slice(t.node.start, t.node.end);
  const missing = missingMessages(assertionMessages([t.node]), want.messages);
  const touchOk = /\btouch:\s*true\b/u.test(code) && /\.tap\(/u.test(code);
  const desktopOk = /\bU19_DESKTOP\b/u.test(code) && /\bmouseUp:\s*true\b/u.test(code) && /lastLine\.bottom/u.test(code) && /lastLine\.right/u.test(code) && !/\btouch:\s*true\b/u.test(code);
  return [
    ...(missing.length > 0 ? [`「${want.prefix}」少了断言：${missing.join(" / ")}`] : []),
    ...(/\bwithU19Board\(/u.test(code) ? [] : [`「${want.prefix}」不再经 withU19Board 打开真实看板`]),
    ...(want.touch && !touchOk ? [`「${want.prefix}」不再用触屏上下文（touch: true → hasTouch）并 tap`] : []),
    ...(!want.touch && !desktopOk ? [`「${want.prefix}」不再是桌面鼠标选字并对照选区末行位置断言`] : []),
  ];
}

function checkQuoteTests(src: string): readonly string[] {
  const body = parseProgram(QUOTE_E2E_PATH, src);
  const tests = testCalls(body);
  const fileMissing = missingMessages(assertionMessages(body), [...BASELINE_TESTS.flatMap((t) => t.messages), ...BASELINE_HELPER_MESSAGES]);
  return [
    ...tests.flatMap((t) => checkTestShape(t)),
    ...BASELINE_TESTS.flatMap((want) => checkBaselineTest(src, tests, want)),
    ...(fileMissing.length > 0 ? [`文件里少了断言：${fileMissing.join(" / ")}`] : []),
  ];
}

it("[AC-2] board-mobile-quote.e2e.test.ts 保留全部 3 条验收测试、触屏 hasTouch/tap 与桌面鼠标选字位置断言，既有断言一条不少", () => {
  expect(checkQuoteTests(readFileSync(QUOTE_E2E_PATH, "utf8"))).toEqual([]);
  expect(readFileSync(U19_FIXTURE_PATH, "utf8"), "withU19Board 的 touch 选项仍开 hasTouch").toMatch(/\bhasTouch:\s*true\b/u);
});

it("[AC-2] 守卫自检：删断言、删测试、改成 skip、去掉 tap 都会被挡住", () => {
  const src = readFileSync(QUOTE_E2E_PATH, "utf8");
  expect(checkQuoteTests(src.replace("桌面：按钮左沿", "桌面：左沿"))).toHaveLength(2);
  expect(checkQuoteTests(src.replace('it("#736 验收 2', 'it.skip("#736 验收 2'))).toEqual(["「#736 验收 2（触屏下代码块引用按钮照常可用）」用了 .skip"]);
  expect(checkQuoteTests(src.replace(".first().tap();", ".first().click();"))).toEqual(["「#736 验收 2」不再用触屏上下文（touch: true → hasTouch）并 tap"]);
  expect(checkQuoteTests(src.replace('it("#736 验收 3', 'it("#736 验收 x'))).toEqual(["应恰有 1 条「#736 验收 3」测试，实有 0 条"]);
});

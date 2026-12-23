import { expect, it } from "vitest";
import { isSingleOrca, type CommandRow } from "./route-command-test-fixture.ts";

// 「单独一条 orca」：后台不在时，脚本靠它放交结论的那条出去，所以引号里外要分得清。

const SINGLE: readonly CommandRow[] = [
  ["orca", "只有名字"],
  ["orca agents list --json", "平常的查询"],
  ["orca work-group report --text '**结论。**后文（过了）；A && B | C > d $HOME `x`\n第二行 \"引号\"'", "单引号里随便写"],
  ["orca work-group report --text \"**结论。**后文（过了）；A && B | C > d\n第二行 it's\"", "双引号里除了 $ 和反引号都行"],
  ["orca work-group report --text \"他说 \\\"过了；\\\" 就行\"", "双引号里转义的双引号，没有收尾"],
  ["orca work-group report --text 'a'\"b;\"c", "几种引号连着写"],
];

const NOT_SINGLE: readonly CommandRow[] = [
  ["", "空的"],
  ["echo hi", "不是 orca"],
  ["orcax list", "名字只是开头像"],
  ["/tmp/x/orca list", "别处的 orca"],
  ["A=1 orca list", "前置赋值"],
  ["echo 'orca list'", "orca 只是一段字"],
  ["orca report \"$X\"", "双引号里的 $"],
  ["orca report \"花了 $5\"", "双引号里的 $，后面是数字"],
  ["orca report \"$(x)\"", "双引号里的命令替换"],
  ["orca report \"`x`\"", "双引号里的反引号"],
  ["orca report $X", "引号外的 $"],
  ["orca report `x`", "引号外的反引号"],
  ["orca list; x", "分号"],
  ["orca list | x", "管道"],
  ["orca list && x", "&&"],
  ["orca list &", "后台"],
  ["orca list > a.txt", "写文件"],
  ["orca report < a.txt", "读文件"],
  ["orca report (x)", "括号"],
  ["orca list\nx", "换行再接一条"],
  ["orca report 'a'; x 'b'", "分号夹在两段引号中间"],
  ["orca report '\\'; x 'b'", "单引号里的反斜杠不转义，引号已经收了"],
  ["orca report \\\"; x \"b\"", "引号外转义的双引号不开头"],
  ["orca report \\'; x 'b'", "引号外转义的单引号不开头"],
  ["orca report \"a\\\\\"; x \"b\"", "双引号里转义的是反斜杠，引号已经收了"],
  ["orca report 'a", "单引号没收尾"],
  ["orca report \"a", "双引号没收尾"],
];

function misjudged(expected: boolean, rows: readonly CommandRow[]): string[] {
  return rows.flatMap(([command, why]) => (isSingleOrca(command) === expected ? [] : [`${why}｜${command}`]));
}

it("标准 1：整条就是一条 orca，引号里的符号不算", () => {
  expect(misjudged(true, SINGLE)).toEqual([]);
});

it("标准 1、7：不是单独一条 orca：引号外有特殊符号，或双引号里有 $、反引号", () => {
  expect(misjudged(false, NOT_SINGLE)).toEqual([]);
});

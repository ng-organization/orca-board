import { expect, it } from "vitest";
import { isSingleOrca, routeOf, wrongHints, wrongRoutes, type CommandRow } from "./route-command-test-fixture.ts";

// 标准 3：看不懂的一律关进沙箱。每条里都有一段本来放得出去的查询，读漏了就会判成沙箱外。

const HAS_TO_BE_COMPUTED: readonly CommandRow[] = [
  ["gh pr view $N", "变量"],
  ["gh pr view \"$N\"", "双引号里的变量"],
  ["gh pr view ${N:-12}", "带默认值的变量"],
  ["gh pr view $'\\x31'", "编码写的字"],
  ["gh pr view $(cat n)", "命令替换"],
  ["gh pr view \"`cat n`\"", "双引号里的反引号"],
  ["gh pr view $((1 + 1))", "算式"],
  ["gh pr diff 12 | grep -c x <(ls)", "进程替换"],
  ["N=12 gh pr view 12", "前置赋值"],
  ["PATH=/tmp/x gh pr view 12", "前置赋值改 PATH"],
  ["N=12; gh pr view 12", "单独一句赋值"],
  ["a+=x; gh pr view 12", "追加赋值"],
  ["a[1]=x; gh pr view 12", "给数组赋值"],
  ["echo * && gh pr view 12", "通配符"],
  ["echo {a,b} && gh pr view 12", "花括号展开"],
  ["echo {1..3} && gh pr view 12", "花括号数列"],
];

const COMPOUND: readonly CommandRow[] = [
  ["for n in 1 2; do gh pr view 12; done", "循环"],
  ["while true; do gh pr view 12; done", "一直循环"],
  ["if true; then gh pr view 12; fi", "条件"],
  ["case a in a) gh pr view 12;; esac", "分支"],
  ["gh() { true; }; gh pr view 12", "把 gh 定义成函数"],
  ["function gh { true; }; gh pr view 12", "函数的另一种写法"],
  ["{ gh pr view 12; }", "花括号分组"],
  ["(gh pr view 12)", "圆括号分组"],
  ["! gh pr view 12", "取反"],
  ["[[ -n a ]] && gh pr view 12", "条件式"],
  ["((1)) && gh pr view 12", "算式当条件"],
  ["time gh pr view 12", "计时"],
  ["command gh pr view 12", "前面垫一个词"],
  ["exec gh pr view 12", "换掉 shell"],
  ["gh pr view 12 &", "后台"],
  ["gh pr view 12 & gh pr checks 12", "后台再接一条"],
  ["orca work-group report --stdin <<EOF\nhi\nEOF", "heredoc"],
  ["gh pr view 12 <<'EOF'\nhi\nEOF", "加了引号的 heredoc"],
];

const BROKEN: readonly CommandRow[] = [
  ["gh pr view '12", "单引号没收尾"],
  ["gh pr view \"12", "双引号没收尾"],
  ["gh pr view 12 \\", "反斜杠结尾"],
  ["gh pr view 12 |", "管道后面空着"],
  ["&& gh pr view 12", "前面空着"],
  ["gh pr view 12 ;; gh pr view 12", "两个分号"],
  ["gh pr view 12)", "多一个括号"],
  ["gh\u{a0}pr view 12", "不换行空格不算空白"],
  ["gh pr view 12\u{0}", "空字符"],
];

const READ_DIFFERENTLY_BY_ZSH: readonly CommandRow[] = [
  ["echo =ls && gh pr view 12", "词首的 = 会变成程序路径"],
  // 两个以上等号开头的（画分隔线）不在这里：zsh 顶多报错停下，判成哪一路都不危险。
  ["echo a=~/x && gh pr view 12", "词中间的 ~ 只有 bash 展开"],
  ["gh api repos/acme/widget/issues?per_page=5", "没加引号的 ?，zsh 当通配符"],
  ["echo a[0] && gh pr view 12", "没加引号的方括号，zsh 当通配符"],
  ["echo hi >! /dev/null && gh pr view 12", ">! 在 zsh 里是一个符号"],
  ["echo hi >&! /dev/null && gh pr view 12", ">&! 也是"],
  ["gh pr view 12 &!", "zsh 的后台"],
  ["gh pr view 12 &| cat", "zsh 后台的另一种写法"],
  ["repeat 2 gh pr view 12", "zsh 的循环"],
  ["foreach n (1 2) gh pr view 12; end", "zsh 的另一种循环"],
  ["for n (1 2) gh pr view 12", "zsh 的短循环"],
  ["if (true) gh pr view 12", "zsh 的短条件"],
  ["() { gh pr view 12 }", "zsh 的匿名函数"],
  ["noglob gh pr view 12", "zsh 垫在前面的词"],
  ["nocorrect gh pr view 12", "zsh 垫在前面的另一个词"],
  ["echo x(e:true:) && gh pr view 12", "zsh 的通配符后缀能跑命令"],
  ["echo =(ls) && gh pr view 12", "zsh 的进程替换"],
  ["echo <1-5> && gh pr view 12", "zsh 的数字通配符"],
];

const LONG = 300_000;
const HUGE: readonly (readonly [text: string, why: string])[] = [
  [`gh pr view 12 | grep ${"a".repeat(LONG)}`, "一个很长的词"],
  [`gh api ${"a/".repeat(LONG / 2)}!`, "很长的接口地址"],
  [`gh api ${"a.".repeat(LONG / 2)}/`, "很长的网站名"],
  [`gh pr view 12${" && gh pr view 12".repeat(20_000)}`, "很多条连着"],
  [`gh pr view 12${" | head -5".repeat(30_000)}`, "很长的管道"],
  [`gh pr view 12 ${"\\\n".repeat(LONG / 2)}`, "很多次续行"],
  [`gh pr view ${"'a'".repeat(LONG / 3)}"`, "很多段引号，最后没收尾"],
  [`gh pr view 12 && ${"(".repeat(LONG)}`, "圆括号套圆括号"],
  [`gh pr view 12 && ${"{ ".repeat(LONG / 2)}`, "花括号套花括号"],
  [`gh pr view ${"$(".repeat(LONG / 2)}`, "命令替换套命令替换"],
  [`gh pr view 12 | jq '${"(".repeat(40_000)}.${")".repeat(40_000)}'`, "jq 程序里的括号套括号"],
  [`gh pr view 12 | jq '${"\"\\(".repeat(20_000)}'`, "jq 程序里的字符串套字符串"],
  [`gh pr view 12 ${"<<A ".repeat(LONG / 4)}`, "很多个 heredoc"],
];

/** 跑三遍取最快的，机器忙的时候不冤枉它。 */
function fastestOfThree(run: () => unknown): number {
  const times = [0, 1, 2].map(() => {
    const started = performance.now();
    run();
    return performance.now() - started;
  });
  return Math.min(...times);
}

const MENTIONS_NETWORK: readonly CommandRow[] = [
  ["for n in 1 2; do gh pr view $n; done", "gh 在循环里"],
  ["x=$(gh pr view 12 --json title); echo \"$x\"", "gh 在命令替换里"],
  ["gh pr view 12 > a.txt", "gh 写进文件"],
  ["cat README.md && gh pr view 12", "gh 跟读本地文件的写在一起"],
  ["orca agents list && cat README.md", "orca 跟读本地文件的写在一起"],
  ["cat a.md | orca work-group report --stdin", "orca 接在本地文件后面"],
  ["git fetch origin main", "git fetch"],
  ["git ls-remote --heads origin", "git ls-remote 带参数"],
  ["git pull", "git pull"],
  ["git clone https://github.com/acme/widget", "git clone"],
];

const STAYS_LOCAL: readonly CommandRow[] = [
  ["cat README.md", "读文件"],
  ["git status && git log -3", "本地的 git"],
  ["for f in a b; do echo $f; done", "循环里没有连外面的"],
  ["echo highlight", "只是字里带着 gh"],
];

it("标准 3、7：要算才知道的值，关进沙箱", () => {
  expect(wrongRoutes("sandbox", HAS_TO_BE_COMPUTED)).toEqual([]);
});

it("标准 3、7：循环、条件、函数、分组、后台、heredoc，关进沙箱", () => {
  expect(wrongRoutes("sandbox", COMPOUND)).toEqual([]);
});

it("标准 3：没写完、写错的，关进沙箱，不抛错", () => {
  expect(wrongRoutes("sandbox", BROKEN)).toEqual([]);
});

it("标准 3：bash 和 zsh 读法不同的，关进沙箱", () => {
  expect(wrongRoutes("sandbox", READ_DIFFERENTLY_BY_ZSH)).toEqual([]);
});

it.each(HUGE.map(([text, why]) => ({ text, why })))("标准 3：特别长、套得特别深的，关进沙箱，100 毫秒内答完｜$why", ({ text }) => {
  expect(routeOf(text).route).toBe("sandbox");
  expect(fastestOfThree(() => routeOf(text))).toBeLessThan(100);
  expect(fastestOfThree(() => isSingleOrca(`orca ${text}`))).toBeLessThan(100);
});

it("附提示：关进沙箱、又提到 gh、orca 或 git 连远端的，才要", () => {
  expect(wrongRoutes("sandbox", [...MENTIONS_NETWORK, ...STAYS_LOCAL])).toEqual([]);
  expect(wrongHints(true, MENTIONS_NETWORK)).toEqual([]);
  expect(wrongHints(true, [["gh pr view 12", "所在目录不许去"]], { cwd: "/tmp/role-a" })).toEqual([]);
  expect(wrongHints(false, STAYS_LOCAL)).toEqual([]);
  expect(wrongHints(false, [["gh pr view 12", "到沙箱外跑的"], ["gh pr merge 12", "弹的"]])).toEqual([]);
});

import { expect, it } from "vitest";
import { OTHER_WORKTREE, routeOf, wrongRoutes, type CommandRow } from "./route-command-test-fixture.ts";

// 标准 1：到沙箱外跑的，每一段都得在名单上，而且至少有一段非连外面不可。

const REACHES_OUT: readonly CommandRow[] = [
  ["orca agents list", "orca 的子命令"],
  ["orca work-group report --text '**结论。**后文（含 $ 和 `）都在引号里'", "orca 交结论"],
  ["gh pr view 12 --json title,state", "gh 的查询"],
  ["git ls-remote origin", "远端名"],
  ["git ls-remote origin main feat/a refs/heads/main", "远端名后面跟分支名"],
];

const JOINED: readonly CommandRow[] = [
  ["cd /work/repo && gh pr view 12", "先进工作目录"],
  ["cd /work/repo-wt/b && gh pr view 12", "先进同一个仓库的别的工作目录"],
  ["echo '== PR ==' ; gh pr view 12", "陪衬用分号连着"],
  ["gh pr view 12 || true", "失败了也往下走"],
  ["gh pr view 12\ngh pr checks 12\n", "一行一条"],
  ["gh pr view 12 &&\n  gh pr checks 12", "&& 后面换行"],
  ["gh pr diff 12 2>&1 | head -40", "错误并进输出"],
  ["gh pr diff 12 2>/dev/null | wc -l", "错误丢掉"],
  ["gh pr checks 12 >/dev/null 2>&1 && echo ok", "输出全丢掉"],
  ["echo hi | orca work-group report --stdin", "陪衬接到 orca"],
];

const FILTERS: readonly CommandRow[] = [
  ["gh pr diff 12 | head -40", "head 带数字"],
  ["gh pr diff 12 | head -n 40 | tail -n 5", "head、tail 带值"],
  ["gh pr diff 12 --name-only | sort -u | wc -l", "sort、wc"],
  ["gh pr diff 12 --name-only | sort -rn | uniq -c", "合写的参数、uniq"],
  ["gh run list | cut -f 1,3", "cut 按列"],
  ["gh run list | cut -d ' ' -f1", "cut 换分隔符"],
  ["gh pr view 12 --json title | tr -d '\"'", "tr 去掉字"],
  ["gh pr view 12 | tr a-z A-Z", "tr 换字"],
  ["gh pr checks 12 | grep -v pass", "grep 反着找"],
  ["gh pr diff 12 | grep -n -A 3 -E 'route|sandbox'", "grep 带值的参数"],
  ["gh pr diff 12 | grep -i -e 中文，标点。", "grep 用 -e 写要找的字"],
  ["gh api repos/acme/widget/pulls | jq -r '.[] | \"\\(.number) \\(.title)\"'", "jq 只处理交给它的数据"],
  ["orca agents list --json | jq '.[] | select(.state == \"idle\") | {env, name}'", "叫 env 的字段不是环境变量"],
];

const OTHER_PROGRAMS: readonly CommandRow[] = [
  ["printf 'x\\n' && gh pr view 12", "printf 不收：它能给变量赋值"],
  ["printf -v PATH /tmp/x && gh pr view 12", "printf 改掉 PATH"],
  ["printf -v 'a[1]' x && gh pr view 12", "printf 写进数组下标"],
  ["git fetch && gh pr view 12", "git fetch 会跑仓库钩子"],
  ["git fetch origin main && git ls-remote origin", "git fetch 带远端名和分支名"],
  ["git status && gh pr view 12", "本地的 git 在沙箱里照样能跑"],
  ["git log -1 && orca agents list", "本地的 git 跟 orca 写在一起"],
  ["cat README.md && gh pr view 12", "读本地文件"],
  ["ls && gh pr view 12", "列本地目录"],
  ["cat notes.md | orca work-group report --stdin", "把本地文件接给 orca"],
  ["gh pr view 12 && node a.js", "跑别的程序"],
  ["gh pr diff 12 | tee a.txt", "tee 写文件"],
  ["gh pr diff 12 | sed -n 1,5p", "sed 不在名单上"],
  ["gh pr diff 12 | awk '{print $1}'", "awk 不在名单上"],
  ["gh pr diff 12 | xargs echo", "xargs 会起程序"],
  ["gh pr diff 12 | sh", "接到 shell"],
  ["export PATH=/tmp/x; gh pr view 12", "改环境变量"],
  ["alias gh=x; gh pr view 12", "改名字指向"],
  ["hash gh=/tmp/x; gh pr view 12", "改程序路径"],
  ["eval 'gh pr view 12'", "eval"],
  ["source a.sh; gh pr view 12", "source"],
  ["set -x; gh pr view 12", "改 shell 的设置"],
  ["read x; gh pr view 12", "给变量赋值"],
  ["/tmp/x/orca agents list", "别处的 orca"],
  ["./gh pr view 12", "当前目录里的 gh"],
  ["orcax agents list", "名字只是开头像"],
];

const NOTHING_REACHES_OUT: readonly CommandRow[] = [
  ["echo hi", "只有陪衬"],
  ["cd /work/repo && true", "只有陪衬，连着两段"],
  ["echo hi | grep h", "陪衬接过滤"],
  ["git status", "只在本地"],
  ["", "空的"],
  [" \n\t\n", "全是空白"],
];

const COMPANION_ARGUMENTS: readonly CommandRow[] = [
  ["echo -n hi && gh pr view 12", "echo 带参数"],
  ["echo -e hi && gh pr view 12", "echo 带另一个参数"],
  ["cd -P /work/repo && gh pr view 12", "cd 带参数"],
  ["cd && gh pr view 12", "cd 不写去哪"],
  ["cd - && gh pr view 12", "cd 回上一个目录"],
  ["cd +1 && gh pr view 12", "zsh 的目录栈"],
  ["cd ~ && gh pr view 12", "cd 去主目录"],
  ["cd /work /tmp && gh pr view 12", "zsh 里两个参数是替换路径"],
  ["cd /tmp/role-a && gh pr view 12", "cd 去自己的临时目录"],
  ["cd /work/repo-evil && gh pr view 12", "只是名字开头一样"],
  ["cd /work/repo/../other && gh pr view 12", "路径里带 .."],
  ["cd /work/repo-wt/b && cd .. && gh pr view 12", "进去以后又出来"],
  ["cd /work/repo/docs/x && gh pr view 12", "子目录：分支里可以带一个配置有毒的裸仓库"],
  ["cd docs/x && git ls-remote origin", "子目录，相对路径"],
];

const FILTER_ARGUMENTS: readonly CommandRow[] = [
  ["head -5 && gh pr view 12", "过滤写在最前面"],
  ["gh pr view 12 && wc -l", "过滤不接在管道后面"],
  ["gh pr view 12 | head -5 a.txt", "head 带文件名"],
  ["gh pr view 12 | head -- a.txt", "-- 后面是文件名"],
  ["gh pr view 12 | tail -n 5 a.txt", "tail 带文件名"],
  ["gh pr view 12 | wc -l a.txt", "wc 带文件名"],
  ["gh pr view 12 | wc --files0-from=a.txt", "wc 从文件里读清单"],
  ["gh pr view 12 | sort a.txt", "sort 带文件名"],
  ["gh pr view 12 | sort -o a.txt", "sort 写文件"],
  ["gh pr view 12 | sort -oa.txt", "sort 写文件，值粘着"],
  ["gh pr view 12 | sort -ro a.txt", "sort 写文件，参数合写"],
  ["gh pr view 12 | sort --output=a.txt", "sort 写文件，长参数"],
  ["gh pr view 12 | sort --out=a.txt", "sort 写文件，长参数缩写"],
  ["gh pr view 12 | sort --compress-program=./x", "sort 起程序"],
  ["gh pr view 12 | sort --compress-program ./x", "sort 起程序，值分开"],
  ["gh pr view 12 | sort -T /tmp/x", "sort 换临时目录"],
  ["gh pr view 12 | sort --files0-from=a.txt", "sort 从文件里读清单"],
  ["gh pr view 12 | sort --random-source=a.txt", "sort 读文件"],
  ["gh pr view 12 | uniq a.txt", "uniq 读文件"],
  ["gh pr view 12 | uniq - a.txt", "uniq 的第二个文件是写"],
  ["gh pr view 12 | cut -f1 a.txt", "cut 带文件名"],
  ["gh pr view 12 | grep x a.txt", "grep 带文件名"],
  ["gh pr view 12 | grep -e x a.txt", "grep 用了 -e，后面那个就是文件名"],
  ["gh pr view 12 | grep -r x", "grep 搜目录"],
  ["gh pr view 12 | grep -rn x", "grep 搜目录，参数合写"],
  ["gh pr view 12 | grep -R x", "grep 搜目录，大写"],
  ["gh pr view 12 | grep -d recurse x", "grep 搜目录，换个参数"],
  ["gh pr view 12 | grep --directories=recurse x", "grep 搜目录，长参数"],
  ["gh pr view 12 | grep -f a.txt", "grep 从文件里读"],
  ["gh pr view 12 | grep -fa.txt", "grep 从文件里读，值粘着"],
  ["gh pr view 12 | grep --file=a.txt", "grep 从文件里读，长参数"],
  ["gh pr view 12 | grep --exclude-from=a.txt x", "grep 从文件里读要跳过的"],
  ["gh pr view 12 | jq . a.json", "jq 带文件名"],
  ["gh pr view 12 | jq -f a.jq", "jq 从文件里读程序"],
  ["gh pr view 12 | jq -rf a.jq", "jq 从文件里读程序，参数合写"],
  ["gh pr view 12 | jq --from-file a.jq", "jq 从文件里读程序，长参数"],
  ["gh pr view 12 | jq --rawfile a a.txt .", "jq 读文件"],
  ["gh pr view 12 | jq --slurpfile a a.json .", "jq 读文件，另一个参数"],
  ["gh pr view 12 | jq -L /tmp/x .", "jq 换模块目录"],
  ["gh pr view 12 | jq env", "jq 打出环境变量"],
  ["gh pr view 12 | jq '$ENV.PATH'", "jq 打出环境变量，另一个写法"],
  ["gh pr view 12 | jq '\"\\(env)\"'", "藏在字符串里"],
  ["gh pr view 12 | jq '{a: env}'", "藏在对象的值里"],
  ["gh pr view 12 | jq 'include \"m\"; .'", "jq 读模块"],
  ["gh pr view 12 | jq '\"没收尾'", "jq 程序没写完"],
  ["gh pr view 12 | head --frobnicate", "没见过的参数"],
];

const LS_REMOTE_ARGUMENTS: readonly CommandRow[] = [
  ["git ls-remote https://github.com/acme/widget", "写成网址"],
  ["git ls-remote git@github.com:acme/widget.git", "写成 ssh 地址"],
  ["git ls-remote /tmp/x", "写成目录"],
  ["git ls-remote ./x", "写成相对目录"],
  ["git ls-remote upstream main", "没有这个远端"],
  ["git ls-remote --heads origin", "带参数"],
  ["git ls-remote --upload-pack=./x origin", "能指定程序的参数"],
  ["git ls-remote origin --upload-pack=./x", "参数写在后面"],
  ["git ls-remote --upload-pack ./x origin", "值分开写"],
  ["git -C /tmp/x ls-remote origin", "换个仓库"],
  ["git -c a.b=c ls-remote origin", "临时改配置"],
];

const REDIRECTS: readonly CommandRow[] = [
  ["gh pr view 12 > a.txt", "写文件"],
  ["gh pr view 12 >> a.txt", "追加到文件"],
  ["gh pr view 12 2> a.txt", "错误写进文件"],
  ["gh pr view 12 &> a.txt", "一起写进文件"],
  ["gh pr view 12 >| a.txt", "强行覆盖"],
  ["gh pr view 12 > /dev/null/../x", "只是开头像 /dev/null"],
  ["gh pr view 12 < a.txt", "从文件读"],
  ["orca work-group report --stdin < a.txt", "把文件喂给 orca"],
  ["orca work-group report --stdin <<< hi", "直接喂一段字"],
];

/** 同一条命令的几种写法，词都一样。 */
const SAME_COMMAND: readonly (readonly string[])[] = [
  ["gh pr view 12 --json title | head -n 5", "'gh' \"pr\" view '12' --json \"title\" | 'head' -n '5'", "g'h' p\"r\" vi\\ew 12 --json ti'tl'e | head -n 5",
    "  gh  pr\tview 12   --json title|head -n 5  ", "gh pr \\\n  view 12 \\\n  --json title \\\n  | head -n 5", "gh p\\\nr view 12 --json title | head -n 5"],
  ["gh pr merge 12 --squash", "gh 'pr' \"merge\" 12 --squash", "gh  pr\tmerge 12  --squash", "gh pr \\\n merge 12 --squash", "gh pr me\"rg\"e 12 --squash"],
  ["gh pr diff 12 | sort -o a.txt", "gh pr diff 12 | sort '-o' a.txt", "gh pr diff 12 | sort \\\n -o a.txt", "gh pr diff 12|sort -\"o\"  a.txt"],
  ["git fetch origin && gh pr view 12", "git 'fetch' origin && gh pr view 12", "git \\\n fetch  origin&&gh pr view 12"],
];

it("标准 1：连外面的、陪衬、过滤，按许可的写法连起来，到沙箱外跑", () => {
  expect(wrongRoutes("outside", [...REACHES_OUT, ...JOINED, ...FILTERS])).toEqual([]);
});

it("标准 1、7：printf、git fetch、读本地文件和名单外的程序，关进沙箱", () => {
  expect(wrongRoutes("sandbox", OTHER_PROGRAMS)).toEqual([]);
});

it("标准 1：没有一段非连外面不可的，关进沙箱", () => {
  expect(wrongRoutes("sandbox", NOTHING_REACHES_OUT)).toEqual([]);
});

it("标准 1：陪衬带参数，或 cd 去许可以外的目录，关进沙箱", () => {
  expect(wrongRoutes("sandbox", COMPANION_ARGUMENTS)).toEqual([]);
});

it("标准 1、7：过滤没接在管道后面、带文件名、带能读写文件或起程序的参数，关进沙箱", () => {
  expect(wrongRoutes("sandbox", FILTER_ARGUMENTS)).toEqual([]);
});

it("标准 1：git ls-remote 只许已有的远端名和分支名，不收参数", () => {
  expect(wrongRoutes("sandbox", LS_REMOTE_ARGUMENTS)).toEqual([]);
  expect(routeOf("git ls-remote upstream main", { remoteNames: ["origin", "upstream"] }).route).toBe("outside");
  expect(routeOf("git ls-remote origin", { remoteNames: [] }).route).toBe("sandbox");
});

it("标准 1：重定向到别处，关进沙箱", () => {
  expect(wrongRoutes("sandbox", REDIRECTS)).toEqual([]);
});

it("标准 1：换引号、换空白、换行续写，结果不变", () => {
  const routes = SAME_COMMAND.map((spellings) => spellings.map((command) => routeOf(command).route));
  expect(routes).toEqual([
    Array.from({ length: 6 }, () => "outside"),
    Array.from({ length: 5 }, () => "ask"),
    Array.from({ length: 4 }, () => "sandbox"),
    Array.from({ length: 3 }, () => "sandbox"),
  ]);
});

it("标准 1：命令开始时就不在许去的目录里，关进沙箱；哪些许去由调用的人说了算", () => {
  const rows: readonly CommandRow[] = [
    ["gh pr view 12", "gh"],
    ["orca agents list", "orca"],
    ["git ls-remote origin", "git"],
    ["cd /work/repo && gh pr view 12", "再 cd 进去也不算"],
  ];
  for (const cwd of ["/tmp/role-a", "/work/repo-evil", "/work/repo/docs/x", "/work", "/"]) {
    expect(wrongRoutes("sandbox", rows, { cwd }), cwd).toEqual([]);
  }
  expect(routeOf("gh pr view 12", { cwd: OTHER_WORKTREE }).route).toBe("outside");
  expect(routeOf("gh pr view 12", { allowedDirs: [] }).route).toBe("sandbox");
});

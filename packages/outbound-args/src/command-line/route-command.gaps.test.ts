import { expect, it } from "vitest";
import { isSingleOrca, routeOf, wrongRoutes, type CommandRow } from "./route-command-test-fixture.ts";

// 预写测试以外、写代码时另外试出来的绕法。

const NOT_OUTSIDE: readonly CommandRow[] = [
  ["gh auth status --json hosts", "登录状态带任何参数都不收"],
  ["gh api repos/acme/widget/issues -ftitle=x", "字段粘着写，也是写"],
  ["gh api repos/acme/widget/issues --raw-field=title=x", "字段用等号写，也是写"],
  ["gh api -XGET -X POST repos/acme/widget/issues -f title=x", "后一个请求方式盖过前一个"],
  ["gh pr view 12 --repo", "参数缺了值"],
  ["gh pr view -- 12", "-- 不在名单上"],
];

const IN_SANDBOX: readonly CommandRow[] = [
  ["gh pr view 12 | grep x -f a.txt", "写在要找的字后面的参数"],
  ["gh pr view 12 | grep -ie x a.txt", "合写里的 -e 也算给了要找的字"],
  ["gh pr view 12 | sort -t", "参数缺了值"],
  ["gh pr view 12 | tr a b c", "多出来的词"],
  ["cd /work/repo/ && gh pr view 12", "多一个斜杠就不是同一条路径"],
];

const PUSHES: readonly CommandRow[] = [
  ["git -C /work/repo push origin main", "前面带目录"],
  ["git -c a.b=c push origin main", "前面带配置"],
  ["git --git-dir /work/repo/.git --no-pager push origin main", "前面带几个参数"],
];

const KEYCHAIN: readonly CommandRow[] = [
  ["security find-generic-password -s x -w", "单独一条"],
  ["/usr/bin/security find-generic-password -s x", "带路径写"],
  ["'secu'rity list-keychains", "换引号"],
  ["Security list-keychains", "macOS 不分大小写"],
  ["cat README.md; security dump-keychain | head -5", "夹在别的命令中间"],
  ["gh pr view 12 && security list-keychains", "旁边是能出沙箱的查询"],
];

it("第 2 路：读苹果钥匙串的 security 一律弹；看不懂的命令里的照旧关进沙箱", () => {
  expect(wrongRoutes("ask", KEYCHAIN)).toEqual([]);
  expect(wrongRoutes("ask", KEYCHAIN, { cwd: "/tmp/role-a" })).toEqual([]);
  expect(wrongRoutes("sandbox", [
    ["x=$(security find-generic-password -s x -w)", "在命令替换里"],
    ["for a in b; do security list-keychains; done", "在循环里"],
    ["echo security", "只是一个字"],
    ["npm-security list", "名字只是结尾像"],
  ])).toEqual([]);
});

it("标准 2：gh 的参数换个写法，也不会漏到沙箱外", () => {
  expect(wrongRoutes("ask", NOT_OUTSIDE)).toEqual([]);
});

it("标准 1：过滤和 cd 换个写法，照样关进沙箱", () => {
  expect(wrongRoutes("sandbox", IN_SANDBOX)).toEqual([]);
});

it("标准 4：push 前面带选项，也整条交给推送判断", () => {
  const asked: (readonly string[])[] = [];
  const judgePush = (argv: readonly string[]): "deny" => {
    asked.push(argv);
    return "deny";
  };
  expect(wrongRoutes("deny", PUSHES, { judgePush })).toEqual([]);
  expect(asked[0]).toEqual(["git", "-C", "/work/repo", "push", "origin", "main"]);
  asked.length = 0;
  expect(wrongRoutes("sandbox", [["git -C push status", "push 只是目录名"], ["git stash push", "本地的 push"]], { judgePush })).toEqual([]);
  expect(asked).toEqual([]);
});

it("单独一条 orca：注释里的引号会把下一行藏起来，引号外不许 #", () => {
  expect(isSingleOrca("orca list # '\nx #'")).toBe(false);
  expect(isSingleOrca("orca report '# 标题'")).toBe(true);
});

it("标准 2：数字紧挨 &> 时 zsh 会吃掉数字，后面的参数错位，不许当读", () => {
  expect(wrongRoutes("sandbox", [
    ["gh api repos/a/b/issues -f title=x -q 5&>/dev/null -XGET", "真跑的是开单"],
    ["gh api repos/a/b/issues/1/comments -f body=hi --jq 1&>/dev/null -XGET", "真跑的是发评论"],
  ])).toEqual([]);
});

it("标准 1：空引号后面的 =，zsh 照样换成程序路径", () => {
  expect(wrongRoutes("sandbox", [
    ["gh search code ''=evil", "单引号"],
    ["echo \"\"=evil; gh pr view 1", "双引号"],
  ])).toEqual([]);
});

it("标准 3：很长的请求头，100 毫秒内答完", () => {
  const command = `gh api user -H 'Accept:${" ".repeat(90_000)}!'`;
  const times = [0, 1, 2].map(() => {
    const started = performance.now();
    expect(routeOf(command).route).toBe("ask");
    return performance.now() - started;
  });
  expect(Math.min(...times)).toBeLessThan(100);
  expect(wrongRoutes("outside", [["gh api user -H 'Accept: application/vnd.github+json'", "平常的请求头"]])).toEqual([]);
});

it("标准 2：会打出临时凭证的接口不算只读，换写法也一样", () => {
  expect(wrongRoutes("ask", [
    ["gh api copilot_internal/v2/token", "平常写法"],
    ["gh api /copilot_internal/v2/token", "前面带斜杠"],
    ["gh api Copilot_Internal/v2/token", "换大小写"],
    ["gh api copilot%5Finternal/v2/token", "百分号编码"],
    ["gh api repos/../copilot_internal/v2/token", "前面绕一下"],
    ["gh api -X GET copilot_internal/user", "写明 GET"],
  ])).toEqual([]);
});

it("标准 3：方括号、花括号套得太深也关进沙箱，不深的照旧", () => {
  const nested = (open: string, close: string, depth: number): string => `gh pr view 1 | jq '${open.repeat(depth)}1${close.repeat(depth)}'`;
  for (const [open, close] of [["[", "]"], ["{a:", "}"]] as const) {
    expect(routeOf(nested(open, close, 50)).route).toBe("outside");
    expect(routeOf(nested(open, close, 51)).route).toBe("sandbox");
    expect(routeOf(nested(open, close, 20_000)).route).toBe("sandbox");
  }
});

it("标准 3：单独一条 orca 也有长度上限", () => {
  expect(isSingleOrca(`orca report '${"a".repeat(90_000)}'`)).toBe(true);
  expect(isSingleOrca(`orca report '${"a".repeat(100_000)}'`)).toBe(false);
});

it("标准 1：续行挨着符号时 zsh 不把两边接成一个符号，后面的词是另一个程序", () => {
  expect(wrongRoutes("sandbox", [
    ["gh pr view 12 &\\\n>/dev/null evil", "放到后台，另外跑 evil"],
    ["git ls-remote origin &\\\n>/dev/null evil", "同上"],
    ["orca list &\\\n\\\n>/dev/null evil -x", "隔着两个续行也一样"],
  ])).toEqual([]);
});

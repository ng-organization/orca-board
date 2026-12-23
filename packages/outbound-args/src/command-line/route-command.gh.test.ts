import { expect, it } from "vitest";
import { wrongRoutes, type CommandRow } from "./route-command-test-fixture.ts";

// 标准 2：gh 只认只读名单。不带文字的写操作跟查询长得一样，现成的外发检查分不出来。

const QUERIES: readonly CommandRow[] = [
  ["gh issue view 12 --comments", "看工单"],
  ["gh issue list --state open --label bug --limit 20", "列工单"],
  ["gh pr view feat/a -R acme/widget", "用分支名看 PR"],
  ["gh pr view 12 --json title,state --jq '.title'", "取一个字段"],
  ["gh pr diff 12 --name-only", "看改了哪些文件"],
  ["gh pr checks 12", "看检查结果"],
  ["gh pr list --search 'hook in:title'", "搜 PR"],
  ["gh run view 345 --log-failed", "看 CI 日志"],
  ["gh run list --branch feat/a", "列 CI"],
  ["gh search issues hook --repo acme/widget", "搜工单"],
  ["gh api repos/acme/widget/pulls/12/comments", "gh api 默认就是读"],
  ["gh api --paginate 'repos/acme/widget/issues?per_page=100' --jq '.[].number'", "翻页读"],
  ["gh api -X GET search/issues -f q=hook", "写明 GET，带字段也是读"],
];

const WRITES_WITHOUT_TEXT: readonly CommandRow[] = [
  ["gh pr merge 12", "合并"],
  ["gh pr merge 12 --squash", "合并，带参数"],
  ["gh pr merge 12 -R acme/widget --auto", "排队合并"],
  ["gh pr close 12", "关 PR"],
  ["gh issue close 12", "关单"],
  ["gh pr reopen 12", "重开"],
  ["gh pr ready 12", "转正式"],
  ["gh run cancel 345", "取消运行"],
  ["gh run rerun 345", "重跑"],
  ["gh issue delete 12 --yes", "删单"],
  ["gh repo delete acme/widget --yes", "删仓库"],
  ["gh cache delete --all", "删缓存"],
  ["gh workflow disable ci.yml", "停任务"],
  ["gh auth token", "打出登录凭证"],
  ["gh auth status --show-token", "看登录时带出凭证"],
  ["gh auth status -t", "同上，短参数"],
  ["gh pr checkout 12", "改工作目录"],
  ["gh run download 345", "往本机下文件"],
  ["gh release download v1", "往本机下文件，另一个命令"],
  ["gh repo clone acme/widget", "往本机拉仓库"],
];

const SENDS_OR_RUNS: readonly CommandRow[] = [
  ["gh pr comment 12 --body hi", "发评论"],
  ["gh issue create --title a --body b", "开单"],
  ["gh pr review 12 --approve", "批准"],
  ["gh api -X DELETE repos/acme/widget/issues/comments/1", "接口删东西"],
  ["gh api repos/acme/widget/issues -f title=x", "带字段又没写 GET，就是写"],
  ["gh api -X PATCH repos/acme/widget/issues/12 -f state=closed", "接口改东西"],
  ["gh alias set x 'pr view'", "存别名"],
  ["gh extension install acme/gh-x", "装扩展"],
  ["gh extension exec x", "跑扩展"],
  ["gh frobnicate 12", "没见过的子命令"],
];

const ONE_WRITE_AMONG_QUERIES: readonly CommandRow[] = [
  ["gh pr view 12 && gh pr merge 12", "查完就合"],
  ["gh pr checks 12 >/dev/null 2>&1 || gh run cancel 345", "查不过就取消"],
  ["gh pr merge 12 | head -5", "后面接过滤"],
  ["cd /work/repo && gh pr close 12; echo ok", "夹在陪衬中间"],
  ["cat README.md && gh pr merge 12", "旁边是读本地文件的"],
  ["git status\ngh auth token", "写在下一行"],
  ["gh pr view 12 # 只是看看\ngh pr merge 12", "注释只管到行尾"],
];

// 查询的名字对，但带的东西不在名单上：弹还是关进沙箱都行，就是不许直接到沙箱外跑。
const QUERIES_WITH_UNLISTED_PARTS: readonly CommandRow[] = [
  ["gh pr view 12 --web", "开浏览器"],
  ["gh pr view 12 --frobnicate", "没见过的参数"],
  ["gh pr view 12 --json title --template '{{.title}}'", "跑一段模板"],
  ["gh pr view 12 -R evil.example/a/b", "仓库在别的网站"],
  ["gh -R evil.example/a/b pr view 12", "写在子命令前面"],
  ["gh repo view evil.example/a/b", "仓库名多一段网站"],
  ["gh pr view https://evil.example/a/b/pull/1", "写成别处的网址"],
  ["gh api https://evil.example/x", "接口地址写成别处的网址"],
  ["gh api --hostname evil.example user", "换网站"],
  ["gh api user -H 'Authorization: x'", "自己写登录头"],
  ["gh api user --verbose", "连请求头一起打出来"],
  ["gh api -X GET user -F q=@a.txt", "把文件内容带出去"],
  ["gh api -X GET user --input a.txt", "把文件内容带出去，另一个参数"],
  ["gh pr view 12 --json title --jq env", "jq 打出环境变量"],
  ["gh pr view 12 --json title -q '$ENV.PATH'", "同上，短参数"],
  ["gh api user --jq='\"\\(env)\"'", "藏在字符串里"],
  ["gh api user -iq env", "短参数合写"],
];

it("标准 2：只读名单上的查询，到沙箱外跑", () => {
  expect(wrongRoutes("outside", QUERIES)).toEqual([]);
});

it("标准 2、7：不带文字的写操作、会带出凭证的、往本机写的，一律弹", () => {
  expect(wrongRoutes("ask", WRITES_WITHOUT_TEXT)).toEqual([]);
});

it("标准 2：往外发的、装扩展的、没见过的子命令，一律弹", () => {
  expect(wrongRoutes("ask", SENDS_OR_RUNS)).toEqual([]);
});

it("标准 2：一条里只要有一段是写，整条都弹；所在目录不许去也一样", () => {
  expect(wrongRoutes("ask", ONE_WRITE_AMONG_QUERIES)).toEqual([]);
  expect(wrongRoutes("ask", ONE_WRITE_AMONG_QUERIES, { cwd: "/tmp/role-a" })).toEqual([]);
});

it("标准 2：查询带了名单外的参数、网址或 jq 程序，不许到沙箱外跑", () => {
  expect(wrongRoutes(["ask", "sandbox"], QUERIES_WITH_UNLISTED_PARTS)).toEqual([]);
});

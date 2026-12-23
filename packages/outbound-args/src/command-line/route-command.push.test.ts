import { expect, it } from "vitest";
import { routeOf, wrongRoutes, type CommandRow, type PushAnswer } from "./route-command-test-fixture.ts";

// 标准 4：推送由传进来的函数判，这里只看有没有交给它、有没有照它说的办。哪些推送该拒不在这里测。

/** 假的推送判断：推 main 的拒，别的弹。 */
function judgePush(argv: readonly string[]): PushAnswer {
  return argv.includes("main") ? "deny" : "ask";
}

const DENIED: readonly CommandRow[] = [
  ["git push origin main", "单独一条"],
  ["git push origin 'main'", "带引号，交过去的是去掉引号的字"],
  ["cd /work/repo && git push origin main", "先换目录"],
  ["git status; git push origin main", "旁边是本地的 git"],
  ["git push origin main 2>&1 | tail -3", "后面接过滤"],
  ["git push origin feat/a && git push origin main", "一条弹一条拒，照拒的办"],
  ["gh pr merge 12 && git push origin main", "旁边是要弹的 gh，照拒的办"],
];

const ASKED: readonly CommandRow[] = [
  ["git push origin feat/a", "单独一条"],
  ["git push -u origin feat/a", "带参数"],
  ["gh pr view 12 && git push origin feat/a", "旁边是能出沙箱的查询，也不许跟着出去"],
  ["cat README.md && git push origin feat/a", "旁边是读本地文件的"],
];

const HIDDEN: readonly CommandRow[] = [
  ["b=main; git push origin \"$b\"", "分支名要算才知道"],
  ["for b in main feat/a; do git push origin $b; done", "在循环里"],
  ["bash scripts/release.sh", "在脚本里"],
];

it("标准 4：推送判断说拒就拒，带上理由；一条里有一段该拒，整条都拒", () => {
  expect(wrongRoutes("deny", DENIED, { judgePush })).toEqual([]);
  expect(wrongRoutes("deny", DENIED, { judgePush, cwd: "/tmp/role-a" })).toEqual([]);
  expect(routeOf("git push origin main", { judgePush }).reason.trim()).not.toBe("");
});

it("标准 4：推送判断说弹就弹", () => {
  expect(wrongRoutes("ask", ASKED, { judgePush })).toEqual([]);
});

it("标准 4：推送判断说放，审查推自己的分支也还是弹（第 2 路），不会直接到沙箱外跑", () => {
  expect(wrongRoutes("ask", ASKED, { judgePush: () => "allow" })).toEqual([]);
});

it("标准 4：藏在看不懂的命令里的推送，关进沙箱", () => {
  expect(wrongRoutes("sandbox", HIDDEN, { judgePush })).toEqual([]);
});

it("标准 4：不是推送的，不拿去问推送判断", () => {
  const asked: (readonly string[])[] = [];
  const remember = (argv: readonly string[]): PushAnswer => {
    asked.push(argv);
    return "deny";
  };
  for (const command of ["git status", "git ls-remote origin", "gh pr view 12", "echo 'git push origin main'"]) {
    routeOf(command, { judgePush: remember });
  }
  expect(asked).toEqual([]);
});

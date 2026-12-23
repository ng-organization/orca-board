// 目标在不在项目里：相对路径、`..`、引号和空格、worktree 副本、软链接、cd。
import { expect, it } from "vitest";
import {
  allowed, CHANGE_BLOCKED, changeFiles, command, decide, LINK_TO_PROJECT, LINK_TO_WORKTREE_SOURCE, OUTSIDE, PROJECT, SPACED_WORKTREE,
  withoutMessage, WORKTREE,
} from "./guard-decision-test-fixture.ts";

type Row = readonly [cwd: string, path: string];

const INSIDE_PATHS: readonly Row[] = [
  [PROJECT, "a.ts"],
  [PROJECT, "./src/../a.ts"],
  [`${PROJECT}/src`, "../a.ts"],
  [OUTSIDE, "../app/a.ts"],
  [OUTSIDE, `${PROJECT}/a.ts`],
  // 走出去再走回来
  [PROJECT, "../app/a.ts"],
  [OUTSIDE, `${PROJECT}/../app/src/a.ts`],
  // 项目目录本身，和名字以两个点开头的文件
  [OUTSIDE, PROJECT],
  [OUTSIDE, `${PROJECT}/`],
  [PROJECT, "."],
  [PROJECT, "..notes/a.ts"],
  // worktree 副本
  [OUTSIDE, `${WORKTREE}/src/a.ts`],
  [WORKTREE, "src/a.ts"],
  [OUTSIDE, WORKTREE],
  // 软链接：指向项目、指向 worktree 里的一层、当前目录就是软链接
  [OUTSIDE, `${LINK_TO_PROJECT}/src/a.ts`],
  [OUTSIDE, "current/src/a.ts"],
  [OUTSIDE, `${LINK_TO_WORKTREE_SOURCE}/a.ts`],
  [LINK_TO_PROJECT, "src/a.ts"],
];

const OUTSIDE_PATHS: readonly Row[] = [
  [OUTSIDE, "a.ts"],
  [PROJECT, "../tmp/a.ts"],
  [PROJECT, `${PROJECT}/../tmp/a.ts`],
  [`${PROJECT}/src`, "../../tmp/a.ts"],
  // 名字只差一截的兄弟目录
  [PROJECT, "/work/app-old/a.ts"],
  [PROJECT, "../app-old/a.ts"],
  [PROJECT, "/work/application/a.ts"],
  [OUTSIDE, "/work/app-worktrees/fix-login-2/a.ts"],
  [OUTSIDE, "/work/my"],
  // 名字像软链接的
  [OUTSIDE, "current-old/a.ts"],
];

it.each(INSIDE_PATHS)("① 路径在项目里，工具和命令都拦：在 %s 改 %s", async (cwd, path) => {
  for (const event of [changeFiles([path], { cwd }), command(`rm -r ${path}`, { cwd }), command(`echo hi > ${path}`, { cwd })]) {
    expect(withoutMessage(await decide(event))).toEqual(CHANGE_BLOCKED);
  }
});

it.each(OUTSIDE_PATHS)("① 路径不在项目里，工具和命令都放：在 %s 改 %s", async (cwd, path) => {
  for (const event of [changeFiles([path], { cwd }), command(`rm -r ${path}`, { cwd }), command(`echo hi > ${path}`, { cwd })]) {
    expect(await decide(event)).toEqual(allowed("outside_project"));
  }
});

it.each([
  `rm "${SPACED_WORKTREE}/src/a.ts"`,
  `rm '${SPACED_WORKTREE}/src/a.ts'`,
  "rm /work/my\\ app/src/a.ts",
  "rm /work/\"my app\"/src/a.ts",
  `echo hi > "${SPACED_WORKTREE}/my notes.txt"`,
  `mv "${SPACED_WORKTREE}/a b.ts" "/work/tmp/a b.ts"`,
  "cd \"/work/my app\" && rm a.ts",
])("① 带引号和空格的路径，拦：%s", async (text) => {
  expect(withoutMessage(await decide(command(text, { cwd: OUTSIDE })))).toEqual(CHANGE_BLOCKED);
});

it.each([
  "rm \"/work/tmp/my app/a.ts\"",
  "rm '/work/my app old/a.ts'",
  "echo hi > /work/my\\ apple.txt",
])("① 带引号和空格的路径，放：%s", async (text) => {
  expect(await decide(command(text))).toEqual(allowed("outside_project"));
});

it.each([
  [OUTSIDE, `cd ${PROJECT} && rm a.ts`],
  [OUTSIDE, "cd ../app/src; rm a.ts"],
  [OUTSIDE, `cd ${PROJECT}\necho hi > a.ts`],
  [OUTSIDE, `cd ${LINK_TO_PROJECT} && rm a.ts`],
  [OUTSIDE, `cd ${WORKTREE} && cd src && rm a.ts`],
  [OUTSIDE, `cd $SOMEWHERE && cd ${PROJECT} && rm a.ts`],
  [PROJECT, `cd "$SOMEWHERE" && rm ${PROJECT}/a.ts`],
  // 括号里的 cd 出了括号就不算
  [PROJECT, "(cd /work/tmp && orca agents list); rm a.ts"],
])("命令里写明的 cd 要跟着走，拦：在 %s 跑 %s", async (cwd, text) => {
  expect(withoutMessage(await decide(command(text, { cwd })))).toEqual(CHANGE_BLOCKED);
});

it.each([
  "cd /work/tmp && rm a.ts",
  "cd ../tmp; echo hi > a.ts",
  "cd src && cd ../../tmp && rm a.ts",
  "(cd /work/tmp && rm a.ts)",
])("命令里写明的 cd 要跟着走，放：在项目里跑 %s", async (text) => {
  expect(await decide(command(text))).toEqual(allowed("outside_project"));
});

it.each([
  "cd $SOMEWHERE && rm a.ts",
  "cd \"$SOMEWHERE/src\" && echo hi > a.ts",
  "cd - && rm a.ts",
  "cd && rm a.ts",
  "cd $SOMEWHERE && cd src && rm a.ts",
  "cd $SOMEWHERE && cat a.ts",
  "cd - && rg needle",
])("cd 到认不出的地方，后面的相对路径不知道，不拦、不计数：%s", async (text) => {
  expect(await decide(command(text))).toEqual(allowed("unknown"));
});

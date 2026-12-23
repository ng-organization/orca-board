// ② git 在哪个目录跑：`git -C <目录>` 跟 cd 一样，<版本>:<路径> 从仓库最上层算。
import { expect, it } from "vitest";
import { allowed, command, decide, LINK_TO_PROJECT, OUTSIDE, PROJECT, WORKTREE } from "./guard-decision-test-fixture.ts";

type Row = readonly [cwd: string, text: string];

const COUNTED: readonly Row[] = [
  [OUTSIDE, `git -C ${PROJECT} show HEAD`],
  [OUTSIDE, `git -C ${WORKTREE} diff`],
  [OUTSIDE, `git -C ${LINK_TO_PROJECT} log -p`],
  [OUTSIDE, "git -C ../app grep needle"],
  [OUTSIDE, `git --no-pager -c core.pager=cat -C ${PROJECT} diff`],
  // 几个 -C 接着走，后一个从前一个算起
  [OUTSIDE, "git -C /work -C app show HEAD"],
  [OUTSIDE, `git -C ${PROJECT} blame src/a.ts`],
  [OUTSIDE, `git -C ${PROJECT} diff main -- src/a.ts`],
  [OUTSIDE, `cd /work && git -C app diff`],
  // 只管这一条 git，后面的命令还在原来的目录
  [PROJECT, "git -C /work/tmp diff; cat src/a.ts"],
  // 写死的路径不看 -C 认不认得出
  [PROJECT, `git -C "$X" diff -- ${PROJECT}/src/a.ts`],
  // 版本是变量，路径写明了
  [PROJECT, "git show \"$REVISION:src/a.ts\""],
  [PROJECT, "git show :src/a.ts"],
  [PROJECT, "git diff main -- . ':!docs'"],
];

it.each(COUNTED)("在 %s 跑 %s：算一次读", async (cwd, text) => {
  expect(await decide(command(text, { cwd }))).toEqual(allowed("code_read"));
});

const OUTSIDE_READS: readonly Row[] = [
  [PROJECT, `git -C ${OUTSIDE} diff`],
  [PROJECT, "git -C ../tmp show HEAD"],
  [PROJECT, "git -C .. -C tmp log -p"],
  [PROJECT, `git -C ${OUTSIDE} show HEAD:src/a.ts`],
  [PROJECT, `git -C ${OUTSIDE} blame src/a.ts`],
];

it.each(OUTSIDE_READS)("在 %s 跑 %s：目录在项目外，不算", async (cwd, text) => {
  expect(await decide(command(text, { cwd }), { codeReadsThisTurn: 2 })).toEqual(allowed("outside_project"));
});

it.each([
  "git -C \"$X\" diff",
  "git -C $X show HEAD:src/a.ts",
  "git -C ~/app diff",
  "git -C \"$X\" -C src diff",
  "cd - && git -C src diff",
  "git --git-dir=/work/tmp/.git show HEAD",
  "git --git-dir /work/tmp/.git --work-tree /work/tmp diff",
])("目录认不出：不知道，不计数、不拦：%s", async (text) => {
  expect(await decide(command(text), { codeReadsThisTurn: 2 })).toEqual(allowed("unknown"));
});

it.each([
  [OUTSIDE, `git -C ${PROJECT} diff -- docs/guide.md`],
  [OUTSIDE, `git -C ${PROJECT}/docs diff`],
  // 冒号开头的只是从前面几个里再挑，自己不算一个目标
  [PROJECT, "git diff main -- docs ':!src'"],
  // <版本>:<路径> 从仓库最上层算，不从当前目录算；./ 开头的才从当前目录算
  [`${PROJECT}/src`, "git show HEAD:docs/reference/openapi.json"],
  [`${WORKTREE}/src`, "git show HEAD:docs/reference/openapi.json"],
  [`${PROJECT}/docs`, "git show HEAD:./reference/openapi.json"],
])("在 %s 跑 %s：读的是文档，不算", async (cwd, text) => {
  expect(await decide(command(text, { cwd }), { codeReadsThisTurn: 2 })).toEqual(allowed("document"));
});

it("从仓库最上层算：在 docs 里取代码，照样算一次读", async () => {
  expect(await decide(command("git show HEAD:src/a.ts", { cwd: `${PROJECT}/docs` }))).toEqual(allowed("code_read"));
});

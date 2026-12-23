// ② 读多了派出去：哪些算读一次，到上限拦下。
import { expect, it } from "vitest";
import {
  allowed, command, decide, ENGLISH_SENTENCE, LINK_TO_PROJECT, oneLine, OUTSIDE, PROJECT, READ_BLOCKED, readFiles, withoutMessage, WORKTREE,
} from "./guard-decision-test-fixture.ts";

const COUNTED: readonly string[] = [
  "cat src/a.ts",
  "cat src/a.ts src/b.ts",
  "cat README.md src/a.ts",
  "head -n 20 src/a.ts",
  "head -20 src/a.ts",
  "tail -n 5 src/a.ts",
  "less src/a.ts",
  "nl -ba src/a.ts",
  "sed -n '1,40p' src/a.ts",
  "awk '{print $1}' src/a.ts",
  "grep needle src/a.ts",
  "grep -rn \"two words\" src",
  "rg needle src",
  "rg \"$PATTERN\" src",
  // 没写目标的搜索，按当前目录算
  "rg needle",
  "grep -rn needle",
  "git grep needle",
  "git show HEAD",
  "git show HEAD:src/a.ts",
  "git diff",
  "git diff main -- src/a.ts",
  "git log -p",
  "git log --oneline -p -3",
  "git blame src/a.ts",
  "gh pr diff 12",
  "gh api repos/acme/app/contents/src/a.ts",
  // 接在别的后面、前面带赋值、后面带管道
  "orca agents list && cat src/a.ts",
  "orca agents list; git diff",
  "orca agents list\ncat src/a.ts",
  "LC_ALL=C grep needle src/a.ts",
  "cat src/a.ts | grep needle | head -5",
  "cat src/a.ts 2>/dev/null",
  "cat src/a.ts > /work/tmp/copy.ts",
  // 名字像文档的
  "cat docs-site/a.ts",
  "cat packages/docs-tool/src/a.ts",
  "cat src/readme.md.ts",
];

for (const text of COUNTED) {
  it(`② 算一次，到上限就拦：${oneLine(text)}`, async () => {
    expect(await decide(command(text), { codeReadsThisTurn: 1 })).toEqual(allowed("code_read"));
    expect(withoutMessage(await decide(command(text), { codeReadsThisTurn: 2 }))).toEqual(READ_BLOCKED);
  });
}

/** 读满了再来，好看出它真的不归 ② 管。 */
const FULL = { codeReadsThisTurn: 2 } as const;

const DOCUMENTS: readonly string[] = [
  "cat docs/guide.md",
  "cat docs/reference/openapi.json",
  "rg needle docs",
  "rg needle docs/",
  "cat README.md",
  "cat packages/x/README.md",
  "cat /work/app-worktrees/fix-login/docs/tables.toml",
  "head -n 5 README.md docs/guide.md",
  "git show HEAD:packages/x/README.md",
  "git diff main -- docs/guide.md",
  "cd packages/x && cat README.md",
];

it.each(DOCUMENTS)("② 不计数，读文档：%s", async (text) => {
  expect(await decide(command(text), FULL)).toEqual(allowed("document"));
});

const OUTSIDE_READS: readonly string[] = [
  "cat /work/tmp/a.ts",
  "cat ../app-old/src/a.ts",
  "head -n 20 /work/tmp/run.log",
  "grep needle /work/tmp/run.log",
  "grep -A 3 needle /work/tmp/run.log",
  "grep -e needle /work/tmp/run.log",
  "rg -g '*.ts' needle /work/tmp",
  "sed -n '1,40p' /work/tmp/run.log",
  "awk '{print $1}' /work/tmp/run.log",
  "cd /work/tmp && rg needle",
  "cd /work/tmp && git diff",
];

it.each(OUTSIDE_READS)("② 不计数，读项目外的：%s", async (text) => {
  expect(await decide(command(text), FULL)).toEqual(allowed("outside_project"));
});

const HARMLESS: readonly string[] = [
  "orca agents list",
  "orca agents list | grep x",
  "orca agents list | grep -i x | head -5 | awk '{print $1}'",
  "orca agents list 2>&1 | tail -n 20",
  "ORCA_LOG=debug orca agents list",
  "gh issue view 12",
  "gh issue view 12 --json body | head -40",
  "gh pr view 12",
  "gh api repos/acme/app/issues/12",
  "orca ask 'please cat src/a.ts; git diff'",
  "orca ask --body-file - <<'EOF'\ncat src/a.ts\ngit diff\nEOF",
  "gh issue comment 12 --body \"a && cat src/a.ts\"",
  "echo \"cat src/a.ts\"",
];

for (const text of HARMLESS) {
  it(`② 不计数，不是读代码：${oneLine(text)}`, async () => {
    expect(await decide(command(text), FULL)).toEqual(allowed("nothing_to_check"));
  });
}

it.each(["cat \"$FILE\"", "cat src/$NAME.ts", "head -n 5 $DIR/a.ts", "rg needle $DIR", "cat ~/notes.txt", "python -c 'print(open(\"src/a.ts\").read())'"])(
  "② 不知道，不计数，跟不在项目里分得开：%s",
  async (text) => {
    expect(await decide(command(text), FULL)).toEqual(allowed("unknown"));
  },
);

it.each(["ls src", "git status", "git log --oneline -5", "git branch --show-current"])("② 不在清单上的，不计数、不拦：%s", async (text) => {
  expect(await decide(command(text), FULL)).toMatchObject({ outcome: "allow", countsAsCodeRead: false, message: null });
});

it("② gh 取代码，在哪个目录跑都算", async () => {
  for (const text of ["gh pr diff 12", "gh api repos/acme/app/contents/src/a.ts"]) {
    expect(await decide(command(text, { cwd: OUTSIDE })), text).toEqual(allowed("code_read"));
  }
});

it("② 读、搜的工具：项目和 worktree 里的代码算，软链接、相对路径、项目目录本身也算", async () => {
  const targets = ["src/a.ts", PROJECT, `${WORKTREE}/src/a.ts`, "../app/src/a.ts", `${LINK_TO_PROJECT}/src/a.ts`, "docs-site/a.ts"];
  for (const path of targets) expect(await decide(readFiles([path])), path).toEqual(allowed("code_read"));
});

it("② 读、搜的工具：没写目标按当前目录算", async () => {
  expect(await decide(readFiles([]))).toEqual(allowed("code_read"));
  expect(await decide(readFiles([], { cwd: OUTSIDE }))).toEqual(allowed("outside_project"));
  expect(await decide(readFiles([], { cwd: `${PROJECT}/docs` }))).toEqual(allowed("document"));
});

it("② 读、搜的工具：文档、项目外的不计数；几个目标里有一个是代码就算", async () => {
  for (const path of ["docs", "docs/reference/openapi.json", "README.md", "packages/x/README.md", `${WORKTREE}/docs/guide.md`]) {
    expect(await decide(readFiles([path]), FULL), path).toEqual(allowed("document"));
  }
  expect(await decide(readFiles(["/work/app-old/src/a.ts"]), FULL)).toEqual(allowed("outside_project"));
  expect(await decide(readFiles(["README.md", "src/a.ts"]))).toEqual(allowed("code_read"));
});

it("② 上限前一次放，到了上限和超过上限都拦，那句话是英文、带着上限的数", async () => {
  const read = readFiles(["src/a.ts"]);
  expect(await decide(read, { codeReadsPerTurn: 7, codeReadsThisTurn: 6 })).toEqual(allowed("code_read"));
  for (const codeReadsThisTurn of [7, 9]) {
    const decision = await decide(read, { codeReadsPerTurn: 7, codeReadsThisTurn });
    expect(withoutMessage(decision)).toEqual(READ_BLOCKED);
    expect(decision.message).toMatch(ENGLISH_SENTENCE);
    expect(decision.message).toMatch(/\b7\b/u);
  }
});

it("② 子代理读代码：不计数，读满了也不拦", async () => {
  for (const event of [readFiles(["src/a.ts"], { fromSubagent: true }), command("cat src/a.ts", { fromSubagent: true })]) {
    expect(await decide(event, FULL)).toEqual({ ...allowed("code_read"), countsAsCodeRead: false });
  }
});

// 命令行的各种写法：认得出的判对，认不出的整条「不知道」，不误拦。
import { expect, it } from "vitest";
import {
  allowed, CHANGE_BLOCKED, command, decide, oneLine, OUTSIDE, PROJECT, reply, withoutMessage, type GuardDecision,
} from "./guard-decision-test-fixture.ts";

type Row = readonly [text: string, reason: Parameters<typeof allowed>[0]];

const FULL = { codeReadsThisTurn: 2 } as const;

const ALLOWED: readonly Row[] = [
  // 长得像重定向的比较、没调用的函数、数组
  ["[[ a > b ]] && orca agents list", "unknown"],
  ["(( a > b )); orca agents list", "unknown"],
  ["remove() { rm src/a.ts; }", "unknown"],
  // 目录认不准，后面的相对路径就不判
  ["pushd /work/tmp && rm a.ts", "unknown"],
  ["cd /work/tmp || cd /work/app; rm a.ts", "unknown"],
  ["cd /work/tmp | cat; rm a.ts", "unknown"],
  ["cd /work/tmp & rm a.ts", "unknown"],
  ["cd -P /work/tmp && rm a.ts", "outside_project"],
  // 花括号清单、进程替换、$'…'
  ["rm {/work/tmp/a,/work/tmp/b}", "unknown"],
  ["cat <(orca agents list; rm src/a.ts)", "unknown"],
  ["orca ask $'it\\'s > src/a.ts'", "nothing_to_check"],
  ["orca ask \"say \\\"hi\\\" > src/a.ts\"", "nothing_to_check"],
  // heredoc 的正文在括号外面
  ["(cat <<EOF)\nrm src/a.ts\nEOF", "unknown"],
  // 换行接着写的管道、整段接在管道后面的括号、<<<
  ["orca agents list |\n  grep -r x", "nothing_to_check"],
  ["orca agents list |& grep -r x", "nothing_to_check"],
  ["orca agents list | (grep -r x)", "nothing_to_check"],
  ["grep -r x <<< 'some text'", "nothing_to_check"],
  ["cat - <<'EOF'\nhi\nEOF", "nothing_to_check"],
  // 选项的值不是文件，脚本和模式也不是
  ["sed -i .bak 's/a/b/' /work/tmp/a.txt", "outside_project"],
  ["cp -t /work/tmp src/a.ts src/b.ts", "outside_project"],
  ["rg --files /work/tmp", "outside_project"],
  ["rg --version", "nothing_to_check"],
  ["grep --include '*.ts' -rn needle /work/tmp", "outside_project"],
  ["awk '{print n}' n=3 /work/tmp/a.txt", "outside_project"],
  ["less +G /work/tmp/run.log", "outside_project"],
  ["orca agents list | sed 's/a/b/'", "unknown"],
  ["cat \\\n  README.md", "document"],
  ["gh api repos/acme/app/contents/packages/x/README.md", "document"],
  ["gh api repos/acme/app/contents/docs/tables.toml?ref=main", "document"],
];

for (const [text, reason] of ALLOWED) {
  it(`放，${reason}：${oneLine(text)}`, async () => {
    expect(await decide(command(text), FULL)).toEqual(allowed(reason));
  });
}

it.each([
  "if true; then rm src/a.ts; fi",
  "rm \\\n  src/a.ts",
  "rm -- src/a.ts",
  "/bin/rm src/a.ts",
  "echo $((1 + (2 > 1))) > src/a.ts",
  "orca agents list >& src/all.log",
  "(orca agents list) > src/a.ts",
  "sed -i -e 's/a/b/' .env",
  "cp -t src /work/tmp/a.ts",
  "mv -t src /work/tmp/a.ts",
])("拦：%s", async (text) => {
  expect(withoutMessage(await decide(command(text)))).toEqual(CHANGE_BLOCKED);
});

it("cd 没成才跑的那条，目录不知道", async () => {
  expect(await decide(command(`cd ${PROJECT} || rm a.ts`, { cwd: OUTSIDE }))).toEqual(allowed("unknown"));
});

it("从 < 读的文件算读", async () => {
  expect(await decide(command("cat < src/a.ts"))).toEqual(allowed("code_read"));
  expect(await decide(command("cat src/a.ts <(orca agents list)"))).toEqual(allowed("code_read"));
  expect(await decide(command("gh api repos/acme/app/contents/src/a.ts?ref=main"))).toEqual(allowed("code_read"));
});

it("worktree 放在项目里面时，按里面那一层认文档", async () => {
  const nested = { projectDirs: [PROJECT, `${PROJECT}/trees/one`], ...FULL };
  expect(await decide(command("cat trees/one/docs/tables.toml"), nested)).toEqual(allowed("document"));
});

it("带引号的 [[ 只是一个参数，这一行照样读得懂", async () => {
  expect(await decide(command("grep '[[' src/a.ts"))).toEqual(allowed("code_read"));
  expect(withoutMessage(await decide(command("orca ask \"[[\"; rm src/a.ts")))).toEqual(CHANGE_BLOCKED);
});

it("<> 打开来也能写，按改文件算", async () => {
  expect(withoutMessage(await decide(command("echo x <> src/a.ts")))).toEqual(CHANGE_BLOCKED);
  expect(await decide(command("echo x 1<> /work/tmp/a.txt"))).toEqual(allowed("outside_project"));
});

it(":/ 后面是提交说明，不是绝对路径", async () => {
  expect(await decide(command("git show :/fix"))).toEqual(allowed("code_read"));
  expect(await decide(command("git -C /work/tmp show :/fix"))).toEqual(allowed("outside_project"));
});

const LONG = 50_000;
it.each(["$(", "( ", "<<A ", "cd a;", "'", "${", "-", "\n"])("很长、很深的命令也答得出来，不报错：%j 重复很多遍", async (piece) => {
  expect(await decide(command(piece.repeat(LONG)))).toMatchObject({ outcome: "allow" });
});
it("路径接得太长就是不知道，不一直接下去", async () => {
  expect(await decide(command(`${"cd a;".repeat(LONG)} rm b.ts`))).toEqual(allowed("unknown"));
});

const ENGLISH = "I checked the queue and all three groups are still running and nothing needs your decision right now";
async function judgeChinese(text: string): Promise<GuardDecision["reason"]> {
  return (await decide(reply(text), { replyLanguage: "zh" })).reason;
}

it("回复：四个反引号围起来的代码块，里面三个反引号不算结束", async () => {
  expect(await judgeChinese(`改好了。\n\n\`\`\`\`md\n\`\`\`\n${ENGLISH}\n\`\`\`\n${ENGLISH}\n\`\`\`\``)).toBe("language_not_judged");
});
it("回复：写在一行里的三个反引号不是代码块的开头，后面照样判", async () => {
  expect(await judgeChinese(`\`\`\`orca\`\`\`\n${ENGLISH}`)).toBe("wrong_language");
});
it("回复：带撇号、带重音的词算一个；/tmp、.env、src/ 这样的不算词", async () => {
  expect(await judgeChinese("it's don't we're you'll they've résumé I'm she'd he's")).toBe("language_not_judged");
  expect(await judgeChinese("/tmp .env src/ /etc /usr lib/ .git bin/ ~/x /opt /var")).toBe("language_not_judged");
});

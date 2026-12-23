// ① 不改项目代码：改文件的工具，和命令行里认得出的几种写法。
import { expect, it } from "vitest";
import {
  allowed, CHANGE_BLOCKED, changeFiles, command, decide, ENGLISH_SENTENCE, oneLine, withoutMessage,
} from "./guard-decision-test-fixture.ts";

const BLOCKED: readonly string[] = [
  // 重定向
  "echo hi > src/a.ts",
  "echo hi >src/a.ts",
  "echo hi >> src/a.ts",
  "node build.js 2> src/errors.log",
  "node build.js &> src/all.log",
  "orca agents list > notes.txt",
  "cat <<'EOF' > src/a.ts\nexport const a = 1;\nEOF",
  "cat > src/a.ts <<EOF\nexport const a = 1;\nEOF",
  // tee
  "echo hi | tee src/a.ts",
  "echo hi | tee -a src/a.ts",
  "echo hi | tee /work/tmp/copy.txt src/a.ts",
  // sed -i
  "sed -i 's/a/b/' src/a.ts",
  "sed -i '' 's/a/b/' src/a.ts",
  "sed -i.bak -e 's/a/b/' src/a.ts",
  "sed -E -i 's/(a)/b/' src/a.ts",
  // perl -i
  "perl -pi -e 's/a/b/' src/a.ts",
  "perl -i -pe 's/a/b/' src/a.ts",
  "perl -i.bak -pe 's/a/b/' src/a.ts",
  // cp
  "cp /work/tmp/a.ts src/a.ts",
  "cp -r /work/tmp/lib src",
  "cp /work/tmp/a.ts /work/tmp/b.ts src/",
  // mv，两头都看
  "mv /work/tmp/a.ts src/a.ts",
  "mv src/a.ts /work/tmp/a.ts",
  "mv -f src/a.ts src/b.ts",
  // rm
  "rm src/a.ts",
  "rm -rf src",
  "rm /work/tmp/a.ts src/a.ts",
  "rm src/*.ts",
  // 接在别的后面、前面带赋值
  "orca agents list && rm src/a.ts",
  "orca agents list; rm src/a.ts",
  "orca agents list || rm src/a.ts",
  "orca agents list\nrm src/a.ts",
  "FORCE=1 rm src/a.ts",
  "NOTE='two words' LEVEL=2 cp /work/tmp/a.ts src/a.ts",
  "cat <<'EOF' > /work/tmp/note.md\nhello\nEOF\nrm src/a.ts",
  // 真的写了，旁边带着不算写的
  "rm src/a.ts 2>/dev/null",
  "echo hi > src/a.ts 2>&1",
  // 一个认不出、一个认得出
  "rm \"$OLD\" src/a.ts",
  "make build && rm src/a.ts",
];

for (const text of BLOCKED) {
  it(`① 拦：${oneLine(text)}`, async () => {
    const decision = await decide(command(text));
    expect(withoutMessage(decision)).toEqual(CHANGE_BLOCKED);
    expect(decision.message).toMatch(ENGLISH_SENTENCE);
  });
}

const OUTSIDE: readonly string[] = [
  "echo hi > /work/tmp/a.txt",
  "echo hi >> /work/tmp/a.txt 2>&1",
  "echo hi | tee /work/tmp/a.txt",
  "echo hi | tee -a /work/tmp/a.txt",
  "sed -i 's/a/b/' /work/tmp/a.txt",
  "sed -i '' 's/a/b/' /work/tmp/a.txt",
  "sed -i -e 's/a/b/' /work/tmp/a.txt",
  "perl -pi -e 's/a/b/' /work/tmp/a.txt",
  "perl -i -pe 's/a/b/' /work/tmp/a.txt",
  "cp /work/tmp/a.txt /work/tmp/b.txt",
  "cp src/a.ts /work/tmp/a.ts",
  "mv /work/tmp/a.txt /work/tmp/b.txt",
  "rm /work/tmp/a.txt",
  "rm -rf /work/tmp/out",
  "cat <<'EOF' > /work/tmp/note.md\nrm src/a.ts\necho hi > src/b.ts\nEOF",
  "cat <<-EOF > /work/tmp/note.md\n\tmv src/a.ts src/b.ts\n\tEOF",
];

for (const text of OUTSIDE) {
  it(`① 放，认出来了、不在项目里：${oneLine(text)}`, async () => {
    expect(await decide(command(text))).toEqual(allowed("outside_project"));
  });
}

const HARMLESS: readonly string[] = [
  "orca agents list 2>&1",
  "orca ask 'may I run rm src/a.ts?'",
  "orca ask \"first a; rm src/a.ts && echo hi > src/b.ts\"",
  "orca ask --body-file - <<'EOF'\nPlease run:\nrm src/a.ts\necho hi > src/b.ts\nEOF",
  "orca ask \"$(cat <<'EOF'\nRun \"echo hi > src/a.ts; rm src/b.ts\" and it's done.\nEOF\n)\"",
  "gh issue comment 12 --body 'mv src/a.ts src/b.ts; echo hi > src/c.ts'",
  "echo 'a > src/a.ts'",
  "echo \"rm src/a.ts\"",
  "echo a \\> src/a.ts",
  "orca agents list # > src/a.ts",
];

for (const text of HARMLESS) {
  it(`① 放，长得像但不是写：${oneLine(text)}`, async () => {
    expect(await decide(command(text))).toEqual(allowed("nothing_to_check"));
  });
}

it.each(["orca agents list 2>/dev/null", "orca agents list > /dev/null 2>&1", "orca agents list &>/dev/null"])(
  "① 放，扔掉输出不算写：%s",
  async (text) => {
    expect(await decide(command(text))).toMatchObject({ outcome: "allow", countsAsCodeRead: false, message: null });
  },
);

const UNKNOWN: readonly string[] = [
  "python -c 'open(\"src/a.ts\", \"w\").write(\"x\")'",
  "git apply /work/tmp/fix.patch",
  "make",
  "make build 2>&1",
  "echo hi > $OUT/a.ts",
  "echo hi > \"$OUT\"",
  "rm ${DIR}/a.ts",
  "rm src/$NAME.ts",
  "cp /work/tmp/a.ts \"$DIR/a.ts\"",
  "mv /work/tmp/a.ts $DIR",
  "echo hi | tee \"$OUT\"",
  "echo hi > ~/notes.txt",
];

it.each(UNKNOWN)("① 不知道，不拦，跟不在项目里分得开：%s", async (text) => {
  expect(await decide(command(text))).toEqual(allowed("unknown"));
});

it("① 改文件的工具：目标在项目里就拦，项目里的文档也算，说一句英文", async () => {
  for (const paths of [["src/a.ts"], ["/work/app/src/a.ts"], ["docs/guide.md"], ["README.md"], ["/work/tmp/a.ts", "src/a.ts"]]) {
    const decision = await decide(changeFiles(paths));
    expect(withoutMessage(decision), paths.join(" ")).toEqual(CHANGE_BLOCKED);
    expect(decision.message, paths.join(" ")).toMatch(ENGLISH_SENTENCE);
  }
});

it("① 改文件的工具：目标在项目外放行；没写目标是不知道", async () => {
  expect(await decide(changeFiles(["/work/tmp/a.ts"]))).toEqual(allowed("outside_project"));
  expect(await decide(changeFiles([]))).toEqual(allowed("unknown"));
});

it("① 对接起的子代理改项目文件，照拦", async () => {
  for (const event of [changeFiles(["src/a.ts"], { fromSubagent: true }), command("rm src/a.ts", { fromSubagent: true })]) {
    expect(withoutMessage(await decide(event))).toEqual(CHANGE_BLOCKED);
  }
});

it.each(["cat src/a.ts > src/b.ts", "sed -n '1,5p' src/a.ts | tee src/b.ts", "cat src/a.ts && rm src/b.ts"])(
  "一条命令既写项目文件又读代码：按 ① 拦，不计数，读满了也一样：%s",
  async (text) => {
    for (const codeReadsThisTurn of [0, 2]) {
      expect(withoutMessage(await decide(command(text), { codeReadsThisTurn }))).toEqual(CHANGE_BLOCKED);
    }
  },
);

import { afterEach, describe, expect, it } from "vitest";
import { checkRepoComments } from "../check-comments.ts";
import { createTempGitRepo, type TempGitRepo } from "./comments.acceptance-test-fixture.ts";

const repos: TempGitRepo[] = [];

async function linesAfterChange(before: string, after: string): Promise<readonly number[]> {
  const repo = await createTempGitRepo({ "src/a.ts": before });
  repos.push(repo);
  await repo.git("checkout", "-b", "feat/change");
  await repo.write("src/a.ts", after);
  await repo.commitAll("refactor: change");
  return (await checkRepoComments({ repoRoot: repo.root })).violations.map((violation) => violation.line);
}

afterEach(async () => {
  while (repos.length > 0) {
    await repos.pop()?.cleanup();
  }
});

describe("旧注释段删掉其中一行，也算改到了这一段", () => {
  it.each([
    {
      label: "连着的整行注释",
      before: "// 甲\n// 不许乙\n// 丙\nexport const a = 1;\n",
      after: "// 甲\n// 丙\nexport const a = 1;\n",
    },
    {
      label: "文档注释",
      before: "/**\n * 甲\n * 不许乙\n */\nexport const a = 1;\n",
      after: "/**\n * 甲\n */\nexport const a = 1;\n",
    },
    {
      label: "删掉的正是外部网址那行，剩下一句普通注释",
      before: "// 见 https://nodejs.org/api/fs.html\n// 普通说明\nexport const a = 1;\n",
      after: "// 普通说明\nexport const a = 1;\n",
    },
  ])("$label", async ({ before, after }) => {
    expect(await linesAfterChange(before, after)).toEqual([1]);
  });

  it("整段删掉不报", async () => {
    expect(await linesAfterChange("// 甲\n// 乙\nexport const a = 1;\n", "export const a = 1;\n")).toEqual([]);
  });
});

describe("新加的注释跟旧段里某一行同文", () => {
  it("报新加的那句，不报没动过的旧段", async () => {
    const before = "// 甲\n// 乙\nexport const a = 1;\n";
    const after = "// 甲\nexport const b = 2;\n// 甲\n// 乙\nexport const a = 1;\n// 新\n";
    expect(await linesAfterChange(before, after)).toEqual([1, 6]);
  });

  it("旧段换位置以后又多抄一份，只报多出来的一份", async () => {
    const before = "// 甲\nexport const a = 1;\n\n// 乙\nexport const b = 2;\n";
    const after = "// 乙\nexport const b = 2;\n\n// 甲\nexport const a = 1;\n\n// 甲\nexport const c = 3;\n";
    expect(await linesAfterChange(before, after)).toHaveLength(1);
  });
});

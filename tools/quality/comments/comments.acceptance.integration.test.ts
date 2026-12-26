import { afterEach, describe, expect, it } from "vitest";
import { checkRepoComments } from "../check-comments.ts";
import {
  createTempGitRepo,
  expectActionableViolation,
  sg,
  type TempGitRepo,
} from "./comments.acceptance-test-fixture.ts";

const repos: TempGitRepo[] = [];

async function makeRepo(files: Readonly<Record<string, string>>): Promise<TempGitRepo> {
  const repo = await createTempGitRepo(files);
  repos.push(repo);
  return repo;
}

afterEach(async () => {
  while (repos.length > 0) {
    await repos.pop()?.cleanup();
  }
});

describe("只查这次改动新加的和改到的注释段", () => {
  it("新加文件里的普通注释红；带外部网址或工具标记的绿", async () => {
    const repo = await makeRepo({ "src/base.ts": "export const base = 1;\n" });
    await repo.git("checkout", "-b", "feat/new");
    await repo.write("src/bad.ts", "// 新加的普通注释\nexport const bad = 1;\n");
    await repo.write("src/ok-url.ts", "// https://nodejs.org/api/path.html\nexport const ok = 1;\n");
    await repo.write("src/ok-marker.ts", `// ${sg("(#123)")} 原因\nexport const m = 1;\n`);
    await repo.commitAll("feat: add files");

    const result = await checkRepoComments({ repoRoot: repo.root });
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(1);
    expectActionableViolation(result.violations[0], "src/bad.ts", 1);
  });

  it("旧注释段没碰的绿；改了一个字的整段红，另起没碰的旧段不报", async () => {
    const repo = await makeRepo({
      "src/legacy.ts": [
        "// 第一段旧注释行 1",
        "// 第一段旧注释行 2",
        "// 第一段旧注释行 3",
        "",
        "// 第二段旧注释",
        "export const keep = 1;",
        "export const tail = 2; // 行尾旧注释",
        "",
      ].join("\n"),
    });
    await repo.git("checkout", "-b", "feat/touch");

    await repo.write(
      "src/legacy.ts",
      [
        "// 第一段旧注释行 1",
        "// 第一段旧注释行 2",
        "// 第一段旧注释行 3",
        "",
        "// 第二段旧注释",
        "export const keep = 99;",
        "export const tail = 22; // 行尾旧注释",
        "",
      ].join("\n"),
    );
    await repo.commitAll("refactor: touch code only");
    expect((await checkRepoComments({ repoRoot: repo.root })).ok).toBe(true);

    await repo.write(
      "src/legacy.ts",
      [
        "// 第一段旧注释行 1",
        "// 第一段旧注释行 2!",
        "// 第一段旧注释行 3",
        "",
        "// 第二段旧注释",
        "export const keep = 99;",
        "export const tail = 22; // 行尾旧注释",
        "",
      ].join("\n"),
    );
    await repo.commitAll("chore: touch one char in first block");
    const touched = await checkRepoComments({ repoRoot: repo.root });
    expect(touched.ok).toBe(false);
    expect(touched.violations).toHaveLength(1);
    expectActionableViolation(touched.violations[0], "src/legacy.ts", 1);
  });

  it("改动行尾旧注释、多行块注释或 JSX 注释的一个字都红", async () => {
    const repo = await makeRepo({
      "src/end.ts": "export const x = 1; // 旧行尾注释\n",
      "src/block.ts": "/*\n * 旧块注释\n */\nexport const y = 2;\n",
      "src/view.tsx": "export const V = () => (\n  <div>\n    {/* 旧 JSX 注释 */}\n  </div>\n);\n",
    });
    await repo.git("checkout", "-b", "feat/end");
    await repo.write("src/end.ts", "export const x = 1; // 旧行尾注释!\n");
    await repo.write("src/block.ts", "/*\n * 旧块注释!\n */\nexport const y = 2;\n");
    await repo.write("src/view.tsx", "export const V = () => (\n  <div>\n    {/* 旧 JSX 注释! */}\n  </div>\n);\n");
    await repo.commitAll("chore: edit trailing, block, and jsx comments");

    const result = await checkRepoComments({ repoRoot: repo.root });
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(3);
    expectActionableViolation(result.violations.find((v) => v.file === "src/end.ts"), "src/end.ts", 1);
    expectActionableViolation(result.violations.find((v) => v.file === "src/block.ts"), "src/block.ts", 1);
    expectActionableViolation(result.violations.find((v) => v.file === "src/view.tsx"), "src/view.tsx", 3);
  });

  it("只改名、整份挪动、没动字的不报", async () => {
    const repo = await makeRepo({
      "src/old-dir/moved.ts": "// 老注释原样挪走\nexport const moved = 1;\n",
      "src/old-name.ts": "/* 块注释原样改名 */\nexport const renamed = 2;\n",
    });
    await repo.git("checkout", "-b", "feat/move");
    await repo.write("src/new-dir/.keep", "");
    await repo.git("mv", "src/old-dir/moved.ts", "src/new-dir/moved.ts");
    await repo.git("mv", "src/old-name.ts", "src/new-name.ts");
    await repo.commitAll("refactor: move and rename only");

    const result = await checkRepoComments({ repoRoot: repo.root });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("分支落后主干时按分叉点比，不把主干新合入的注释误报到本分支", async () => {
    const repo = await makeRepo({ "src/base.ts": "export const base = 1;\n" });
    await repo.git("checkout", "-b", "feat/behind");
    await repo.write("src/mine.ts", "export const mine = 2;\n");
    await repo.commitAll("feat: my clean change");

    await repo.git("checkout", "main");
    await repo.write("src/from-main.ts", "// 主干后合入的旧注释\nexport const mainVal = 3;\n");
    const newMainSha = await repo.commitAll("feat: main moved forward");
    await repo.git("update-ref", "refs/remotes/origin/main", newMainSha);

    await repo.git("checkout", "feat/behind");
    const result = await checkRepoComments({ repoRoot: repo.root });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("已加入整份查目录（fullCheckDirs）时，目录里没碰过的旧注释也红，目录外仍绿", async () => {
    const repo = await makeRepo({
      "src/cleaned/old.ts": "// 清理目录里的残留注释\nexport const a = 1;\n",
      "src/pending/old.ts": "// 还没清理目录里的旧注释\nexport const b = 2;\n",
    });
    await repo.git("checkout", "-b", "feat/full-dir");
    await repo.write("src/other.ts", "export const c = 3;\n");
    await repo.commitAll("feat: unrelated change");

    const result = await checkRepoComments({
      repoRoot: repo.root,
      fullCheckDirs: ["src/cleaned"],
    });
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(1);
    expectActionableViolation(result.violations[0], "src/cleaned/old.ts", 1);
  });

  it("查指定 8 种扩展名和 .githooks/，跳过 md、json、toml 等非代码文件", async () => {
    const repo = await makeRepo({ "src/base.ts": "export const base = 1;\n" });
    await repo.git("checkout", "-b", "feat/scope");
    await repo.write("docs/note.md", "# 标题\n// 假注释\n");
    await repo.write("data/config.json", '{"note": "// 假注释"}\n');
    await repo.write("config/app.toml", "# toml 注释\nkey = 1\n");
    const checkedFiles: Readonly<Record<string, readonly [string, number]>> = {
      "src/a.ts": ["// 普通注释\nexport const a = 1;\n", 1],
      "src/a.tsx": ["// 普通注释\nexport const A = () => null;\n", 1],
      "src/a.js": ["// 普通注释\nexport const a = 1;\n", 1],
      "src/a.mjs": ["// 普通注释\nexport const a = 1;\n", 1],
      "src/a.css": ["/* 普通注释 */\n.a { color: red; }\n", 1],
      "tools/a.sh": ["#!/usr/bin/env bash\n# 普通注释\necho ok\n", 2],
      "tools/a.py": ["#!/usr/bin/env python3\n# 普通注释\npass\n", 2],
      ".github/workflows/a.yml": ["name: a\n# 普通注释\n", 2],
      ".githooks/pre-push": ["#!/usr/bin/env bash\n# 钩子里的普通注释\necho ok\n", 2],
    };
    for (const [file, [content]] of Object.entries(checkedFiles)) {
      await repo.write(file, content);
    }
    await repo.commitAll("chore: add all checked and non-code files");

    const result = await checkRepoComments({ repoRoot: repo.root });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.file).sort()).toEqual(Object.keys(checkedFiles).sort());
    for (const [file, [, line]] of Object.entries(checkedFiles)) {
      expectActionableViolation(result.violations.find((v) => v.file === file), file, line);
    }
  });
});

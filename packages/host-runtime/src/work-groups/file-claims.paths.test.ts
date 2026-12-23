import { describe, expect, it } from "vitest";
import {
  checkClaimWidth,
  claimPathsOverlap,
  findMissingGeneratedFiles,
  normalizeClaimPaths,
  type ClaimPathsResult,
  type ClaimWidthResult,
  type RejectedPathReason,
} from "./file-claims.ts";

/** 同一个字的两种 Unicode 写法：一个码位，和「字母加重音」两个码位。 */
const COMPOSED = "docs/caf\u00e9/\u8bf4\u660e.md";
const DECOMPOSED = "docs/cafe\u0301/\u8bf4\u660e.md";

function normalized(...raw: readonly string[]): readonly string[] {
  const result = normalizeClaimPaths(raw);
  if (!result.ok) throw new Error(`rejected: ${JSON.stringify(result.rejected)}`);
  return result.paths;
}

function rejectedOf(result: ClaimPathsResult): readonly string[] {
  if (result.ok) throw new Error(`accepted: ${JSON.stringify(result.paths)}`);
  return result.rejected.map(({ path, reason }) => `${reason} ${path}`).sort();
}

const filesIn = (folder: string, count: number): readonly string[] =>
  [...Array(count).keys()].map((index) => `${folder}/file-${String(index)}.ts`);

/** 几个文件夹谁先谁后没有规定，按路径排好再比。 */
function tooWide(result: ClaimWidthResult): ClaimWidthResult {
  if (result.ok) throw new Error("expected the claim to be too wide");
  return { ...result, folders: [...result.folders].sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

describe("文件清单的写法（标准 2）", () => {
  it.each([
    ["开头的 ./", "./src/service/x.ts", "src/service/x.ts"],
    ["中间的 ./", "src/./service/x.ts", "src/service/x.ts"],
    ["多余的 /", "src//service///x.ts", "src/service/x.ts"],
    ["结尾的 /", "src/service/", "src/service"],
    ["几样一起", ".//src/./service//", "src/service"],
  ])("自动去掉%s", (name, raw, expected) => {
    expect(normalized(raw), name).toEqual([expected]);
  });

  it("去重、排好序", () => {
    expect(normalized("src/service/", "src/b.ts", "./src/a.ts", "docs/x.md", "src//a.ts", "src/service")).toEqual([
      "docs/x.md", "src/a.ts", "src/b.ts", "src/service",
    ]);
  });

  it.each([
    "docs/设计 稿/文件清单.md",
    "README.md",
    "app/users/[id].tsx",
    "app/[...slug]/page.tsx",
    "app/[[...slug]]/page.tsx",
    "templates/{name}.ts",
    "docs/a,b.md",
    "src/a..b.ts",
    "src/..cache/x.ts",
    ".github/workflows/ci.yml",
  ])("真有这种名字的照收，写法不变：%s", (path) => {
    expect(normalized(path)).toEqual([path]);
  });

  it.each<readonly [RejectedPathReason, string]>([
    ["wildcard", "src/*.ts"],
    ["wildcard", "src/**"],
    ["wildcard", "src/file-?.ts"],
    ["wildcard", "src/{a,b}.ts"],
    ["wildcard", "app/[id]/*.tsx"],
    ["absolute", "/src/service/x.ts"],
    ["parent", ".."],
    ["parent", "../other/x.ts"],
    ["parent", "src/../x.ts"],
    ["parent", "src/service/.."],
    ["empty", ""],
    ["empty", "./"],
    ["empty", "."],
  ])("拒绝，理由是 %s：%j", (reason, path) => {
    expect(normalizeClaimPaths([path])).toEqual({ ok: false, rejected: [{ path, reason }] });
  });

  it("空清单照收，结果也是空的", () => {
    expect(normalizeClaimPaths([])).toEqual({ ok: true, paths: [] });
  });

  it("好的坏的混着写：整份拒绝，坏的每条都照原来的写法列出，好的不列", () => {
    const result = normalizeClaimPaths(["src/a.ts", "./src/*.ts", "/etc//hosts", "docs/设计稿.md", "../x.ts"]);
    expect(rejectedOf(result)).toEqual(["absolute /etc//hosts", "parent ../x.ts", "wildcard ./src/*.ts"]);
  });
});

describe("两条路径撞不撞（标准 1）", () => {
  it.each([
    ["同一个文件", "src/service/x.ts", "src/service/x.ts"],
    ["上级文件夹", "src/service", "src/service/x.ts"],
    ["隔几层的上级", "src", "src/service/queue/deep/x.ts"],
    ["上级结尾带 /", "src/service/", "src/service/x.ts"],
    ["同一个文件夹，一条结尾带 /", "src/service/", "src/service"],
    ["只差大小写的文件", "docs/README.md", "docs/readme.md"],
    ["上级只差大小写", "Src/Service", "src/service/x.ts"],
    ["同一个字两种 Unicode 写法", COMPOSED, DECOMPOSED],
    ["上级是另一种 Unicode 写法", "docs/caf\u00e9", DECOMPOSED],
    ["中文、带空格", "docs/设计 稿", "docs/设计 稿/文件清单.md"],
    ["带方括号", "app/users/[id].tsx", "app/users/[id].tsx"],
  ])("撞：%s", (name, a, b) => {
    expect([claimPathsOverlap(a, b), claimPathsOverlap(b, a)], name).toEqual([true, true]);
  });

  it.each([
    ["只是名字开头一样", "a/b", "a/bc.ts"],
    ["带 / 也只是名字开头一样", "a/b/", "a/bc.ts"],
    ["中文名字开头一样", "docs/设计", "docs/设计稿/文件清单.md"],
    ["名字里空格前一样", "docs/设计", "docs/设计 稿/文件清单.md"],
    ["同一个文件夹里的两个文件", "src/a.ts", "src/b.ts"],
    ["只是结尾一样", "service/x.ts", "src/service/x.ts"],
    ["方括号不当通配", "app/users/[id].tsx", "app/users/i.tsx"],
    ["点不当通配", "src/a.ts", "src/a-ts"],
  ])("不撞：%s", (name, a, b) => {
    expect([claimPathsOverlap(a, b), claimPathsOverlap(b, a)], name).toEqual([false, false]);
  });
});

describe("文件夹写得太宽（标准 3）", () => {
  it("正好等于上限就过，多一个就拒绝", () => {
    expect(checkClaimWidth(["src/service"], filesIn("src/service", 60), 60)).toEqual({ ok: true });
    expect(checkClaimWidth(["src/service"], filesIn("src/service", 61), 60)).toEqual({
      ok: false, fileCount: 61, maxFiles: 60, folders: [{ path: "src/service", fileCount: 61 }],
    });
  });

  it("几个文件夹合计，列出各有几个；单独写的文件不混进去", () => {
    const existing = [...filesIn("docs/设计 稿", 3), ...filesIn("src/service/queue", 4), "README.md", ...filesIn("other", 90)];
    const paths = ["README.md", "docs/设计 稿", "src/service"];
    expect(checkClaimWidth(paths, existing, 7)).toEqual({ ok: true });
    expect(tooWide(checkClaimWidth(paths, existing, 6))).toEqual({
      ok: false, fileCount: 7, maxFiles: 6, folders: [{ path: "docs/设计 稿", fileCount: 3 }, { path: "src/service", fileCount: 4 }],
    });
  });

  it("逐个写出来的文件不限个数", () => {
    const files = filesIn("src/service", 62);
    expect(checkClaimWidth(files, files, 60)).toEqual({ ok: true });
  });

  it("文件夹重叠的只数一次，每个文件夹仍列自己的个数", () => {
    const existing = [...filesIn("src/service", 2), ...filesIn("src/service/queue", 3)];
    const paths = ["src/service", "src/service/file-0.ts", "src/service/queue"];
    expect(checkClaimWidth(paths, existing, 5)).toEqual({ ok: true });
    expect(tooWide(checkClaimWidth(paths, existing, 4))).toEqual({
      ok: false, fileCount: 5, maxFiles: 4, folders: [{ path: "src/service", fileCount: 5 }, { path: "src/service/queue", fileCount: 3 }],
    });
  });

  it("还不存在的路径不数，名字开头一样的邻居也不数", () => {
    const existing = [...filesIn("src/service", 2), ...filesIn("src/service-worker", 5)];
    expect(checkClaimWidth(["src/service", "src/new-folder", "src/new.ts"], existing, 2)).toEqual({ ok: true });
  });

  it("换个大小写写同一个文件夹，绕不过上限", () => {
    expect(checkClaimWidth(["SRC/Service"], filesIn("src/service", 3), 2)).toEqual({
      ok: false, fileCount: 3, maxFiles: 2, folders: [{ path: "SRC/Service", fileCount: 3 }],
    });
  });
});

describe("generated_files 里主干上没有的（标准 8）", () => {
  const existing = ["docs/reference/openapi.json", "src/generated/a.ts", "a/bc.ts"];

  it("只列出没有的；写的是文件夹时，里面有文件就算有", () => {
    const generated = ["docs/reference/openapi.json", "src/generated", "docs/旧 文档/openapi.json", "a/b"];
    expect([...findMissingGeneratedFiles(generated, existing)].sort()).toEqual(["a/b", "docs/旧 文档/openapi.json"]);
  });

  it("都有就是空的", () => {
    expect(findMissingGeneratedFiles(["docs/reference/openapi.json"], existing)).toEqual([]);
  });
});

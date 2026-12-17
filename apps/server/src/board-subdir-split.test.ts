// #637 验收：看板四个满额目录（agents/、gh/、terminals/、shared/）按子职责拆分子目录、
// gh/ 拆成工单与 CI 两块且保留 ci.css 共用规则、styles.css 所有本地相对 @import 均有效。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const BOARD_SRC_DIR = resolve(import.meta.dirname, "../../board/src");
const NO_DIRECT_FILE_DIRS = ["agents", "gh", "terminals"] as const;
const ALL_TARGET_DIRS = ["agents", "gh", "terminals", "shared"] as const;
const MAX_SUBDIR_NON_TEST_FILES = 9;
const KEBAB_DIR_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const TEST_FILE_RE = /\.test\.tsx?$/u;
const DISALLOWED_SUBDIR_NAMES: ReadonlySet<string> = new Set([
  "components",
  "handlers",
  "helpers",
  "hooks",
  "lib",
  "stores",
  "types",
  "utils",
  "acceptance",
]);

interface SubdirInfo {
  readonly relPath: string;
  readonly name: string;
  readonly absPath: string;
}

function listDirectEntries(dir: string): { files: string[]; dirs: string[] } {
  if (!existsSync(dir)) return { files: [], dirs: [] };
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  return { files, dirs };
}

function collectAllSubdirs(rootAbs: string, rootRel: string): SubdirInfo[] {
  const result: SubdirInfo[] = [];
  const { dirs } = listDirectEntries(rootAbs);
  for (const dirName of dirs) {
    const absPath = join(rootAbs, dirName);
    const relPath = `${rootRel}/${dirName}`;
    result.push({ relPath, name: dirName, absPath });
    result.push(...collectAllSubdirs(absPath, relPath));
  }
  return result;
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files.sort();
}

function findFileByName(dir: string, targetName: string): string | undefined {
  return listFilesRecursive(dir).find((filePath) => {
    const normalized = filePath.split("\\").join("/");
    const slash = normalized.lastIndexOf("/");
    return normalized.slice(slash + 1) === targetName;
  });
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, "");
}

function hasCssClassRule(css: string, className: string): boolean {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const ruleRe = new RegExp(`(?:^|[^.\\w-])\\.${escaped}(?![\\w-])[^{};]*\\{`, "u");
  return ruleRe.test(css);
}

function extractCssImports(css: string): string[] {
  const importRe =
    /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)|"([^"]*)"|'([^']*)')\s*;/gu;
  const targets: string[] = [];
  for (const match of css.matchAll(importRe)) {
    const target = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
    if (target !== undefined) targets.push(target);
  }
  return targets;
}

it("#637 1：agents/、gh/、terminals/ 各至少有 2 个子目录且直属层不再平铺任何文件", () => {
  const failures: string[] = [];
  for (const dirName of NO_DIRECT_FILE_DIRS) {
    const { files, dirs } = listDirectEntries(join(BOARD_SRC_DIR, dirName));
    if (dirs.length < 2) {
      failures.push(`${dirName}/ 直接子目录仅 ${String(dirs.length)} 个（至少需要 2 个）`);
    }
    if (files.length > 0) {
      failures.push(`${dirName}/ 直属层仍有平铺文件：${files.join(", ")}`);
    }
  }
  expect(failures).toEqual([]);
});

it("#637 1：shared/ 至少有 2 个子目录且直属层仅保留登记入口 tokens.css", () => {
  const { files, dirs } = listDirectEntries(join(BOARD_SRC_DIR, "shared"));
  expect(dirs.length, "shared/ 直接子目录至少需要 2 个").toBeGreaterThanOrEqual(2);
  expect(files, "shared/ 直属层只能保留登记入口 tokens.css").toEqual(["tokens.css"]);
});

it("#637 1：四个目录下所有子目录名均为合法小写连字符且不使用禁用词", () => {
  const invalid: string[] = [];
  const allSubdirs = ALL_TARGET_DIRS.flatMap((dirName) =>
    collectAllSubdirs(join(BOARD_SRC_DIR, dirName), dirName),
  );
  expect(allSubdirs.length, "四个目录下至少应存在拆出的子目录").toBeGreaterThanOrEqual(8);
  for (const subdir of allSubdirs) {
    if (!KEBAB_DIR_NAME_RE.test(subdir.name)) {
      invalid.push(`${subdir.relPath}（目录名非合法小写连字符）`);
    }
    if (DISALLOWED_SUBDIR_NAMES.has(subdir.name)) {
      invalid.push(`${subdir.relPath}（使用了禁用目录名 "${subdir.name}"）`);
    }
  }
  expect(invalid).toEqual([]);
});

it("#637 1：四个目录下每个子目录中直接放置的非测试文件数均不超过 9 个", () => {
  const allSubdirs = ALL_TARGET_DIRS.flatMap((dirName) =>
    collectAllSubdirs(join(BOARD_SRC_DIR, dirName), dirName),
  );
  expect(allSubdirs.length, "四个目录下至少应存在拆出的子目录").toBeGreaterThanOrEqual(8);
  const overcrowded = allSubdirs
    .map((subdir) => {
      const { files } = listDirectEntries(subdir.absPath);
      const nonTestCount = files.filter((name) => !TEST_FILE_RE.test(name)).length;
      return { dir: subdir.relPath, nonTestCount };
    })
    .filter((item) => item.nonTestCount > MAX_SUBDIR_NON_TEST_FILES);
  expect(overcrowded).toEqual([]);
});

it("#637 2：gh/ 恰好拆成工单与 CI 两块子目录，且 .ci-toolbar 与 .ci-project-card 留在 CI 的 ci.css", () => {
  const ghRoot = join(BOARD_SRC_DIR, "gh");
  const { dirs } = listDirectEntries(ghRoot);
  expect(dirs, "gh/ 下应恰好拆成工单与 CI 两块子目录").toHaveLength(2);

  const issuesDirs = dirs.filter((dirName) => {
    const dirAbs = join(ghRoot, dirName);
    return (
      findFileByName(dirAbs, "SidebarIssuesPage.tsx") !== undefined &&
      findFileByName(dirAbs, "issues.css") !== undefined
    );
  });
  const ciDirs = dirs.filter((dirName) => {
    const dirAbs = join(ghRoot, dirName);
    return (
      findFileByName(dirAbs, "SidebarCiPage.tsx") !== undefined &&
      findFileByName(dirAbs, "ci.css") !== undefined
    );
  });

  expect(issuesDirs, "gh/ 下应恰好有 1 个包含 SidebarIssuesPage.tsx 与 issues.css 的工单子目录").toHaveLength(1);
  expect(ciDirs, "gh/ 下应恰好有 1 个包含 SidebarCiPage.tsx 与 ci.css 的 CI 子目录").toHaveLength(1);
  expect(issuesDirs[0], "工单与 CI 必须是两个不同的子目录").not.toBe(ciDirs[0]);

  const ciDirName = ciDirs[0];
  const ciCssPath =
    ciDirName === undefined ? undefined : findFileByName(join(ghRoot, ciDirName), "ci.css");
  const ciCss =
    ciCssPath !== undefined && existsSync(ciCssPath)
      ? stripCssComments(readFileSync(ciCssPath, "utf8"))
      : "";
  expect(hasCssClassRule(ciCss, "ci-toolbar"), "CI 的 ci.css 应保留 .ci-toolbar 规则").toBe(true);
  expect(
    hasCssClassRule(ciCss, "ci-project-card"),
    "CI 的 ci.css 应保留 .ci-project-card 规则",
  ).toBe(true);
});

it("#637 3：apps/board/src/styles.css 所有本地相对 @import 均指向真实存在的 .css 文件", () => {
  const stylesPath = join(BOARD_SRC_DIR, "styles.css");
  expect(existsSync(stylesPath), "apps/board/src/styles.css 不存在").toBe(true);
  const css = stripCssComments(readFileSync(stylesPath, "utf8"));
  const relativeImports = extractCssImports(css).filter(
    (target) => target.startsWith("./") || target.startsWith("../"),
  );
  expect(relativeImports.length, "styles.css 应至少包含一条本地相对 @import").toBeGreaterThan(0);
  const broken = relativeImports.filter((target) => {
    if (!target.endsWith(".css")) return true;
    const resolved = resolve(BOARD_SRC_DIR, target);
    return !existsSync(resolved) || !statSync(resolved).isFile();
  });
  expect(broken, "styles.css 存在无效或非 .css 的本地相对 @import").toEqual([]);
});

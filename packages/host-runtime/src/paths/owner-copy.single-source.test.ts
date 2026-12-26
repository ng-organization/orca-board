import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME } from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const HOST_RUNTIME_SRC = join(REPO_ROOT, "packages/host-runtime/src");
const NON_SOURCE = /(?:\.test\.tsx?|-test-fixture\.tsx?|\.(?:integration|e2e)-helper\.tsx?)$|(?:^|\/)(?:node_modules|dist)\//u;
const GUARD_EXPORTS = ["findOwnerCopyCollisions", "isIsolatedRun", "ORCA_ISOLATED_RUN_ENV"];

function productionFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((rel) => /\.tsx?$/u.test(rel))
    .map((rel) => join(dir, rel))
    .filter((file) => !NON_SOURCE.test(relative(REPO_ROOT, file)));
}

function workspaceSourceDirs(group: "apps" | "packages"): string[] {
  const root = join(REPO_ROOT, group);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, "src"));
}

function filesOutsideHostRuntime(): string[] {
  return [...workspaceSourceDirs("apps"), ...workspaceSourceDirs("packages"), join(REPO_ROOT, "tools")]
    .filter((dir) => dir !== HOST_RUNTIME_SRC)
    .flatMap(productionFiles);
}

function matching(files: readonly string[], pattern: RegExp): string[] {
  return files.filter((file) => pattern.test(readFileSync(file, "utf8"))).map((file) => relative(REPO_ROOT, file)).sort();
}

function namesImportedFromHostRuntime(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const names: string[] = [];
  for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']@orca-board\/host-runtime["']/gu)) {
    for (const raw of (match[1] ?? "").split(",")) {
      const name = raw.replace(/^\s*type\s+/u, "").split(/\s+as\s+/u)[0]?.trim() ?? "";
      if (name.length > 0) names.push(name);
    }
  }
  return names;
}

const MARKER_LITERAL = /(["'`])ORCA_ISOLATED_RUN\1|\.ORCA_ISOLATED_RUN\b/u;

function guardExportNames(): string[] {
  const guardFiles = productionFiles(HOST_RUNTIME_SRC).filter((file) => {
    const text = readFileSync(file, "utf8");
    return MARKER_LITERAL.test(text) || /\bfunction\s+findOwnerCopyCollisions\b/u.test(text);
  });
  const names = new Set(GUARD_EXPORTS);
  for (const file of guardFiles) {
    for (const match of readFileSync(file, "utf8").matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/gu)) {
      if (match[1] !== undefined) names.add(match[1]);
    }
  }
  return [...names];
}

function importsGuard(files: readonly string[]): string[] {
  const guardNames = guardExportNames();
  return files
    .filter((file) => namesImportedFromHostRuntime(file).some((name) => guardNames.includes(name)))
    .map((file) => relative(REPO_ROOT, file));
}

describe("#205 4 标记名只在 host-runtime 里定", () => {
  it("#205 4 host-runtime 的源码里定了 ORCA_ISOLATED_RUN", () => {
    expect(matching(productionFiles(HOST_RUNTIME_SRC), MARKER_LITERAL).length).toBeGreaterThan(0);
  });

  it("#205 4 host-runtime 以外的源码（apps、其他 packages、tools）都不自己写 ORCA_ISOLATED_RUN", () => {
    expect(matching(filesOutsideHostRuntime(), MARKER_LITERAL)).toEqual([]);
  });
});

describe("#205 4 交办人那份的清单只在 host-runtime 里定", () => {
  it("#205 4 默认服务名和 macOS 标签从 apps/cli/src/service-spec.ts 搬到 host-runtime，service-spec.ts 从那里引", () => {
    expect(DEFAULT_SERVICE_NAME).toBe("orca-board");
    expect(DEFAULT_DARWIN_LABEL).toBe("io.orca-board.server");
    const specFile = join(REPO_ROOT, "apps/cli/src/system-service/service-spec.ts");
    const spec = readFileSync(specFile, "utf8");
    expect(spec).not.toMatch(/(["'`])orca-board\1/u);
    expect(spec).not.toMatch(/(["'`])io\.orca-board\.server\1/u);
    expect(namesImportedFromHostRuntime(specFile)).toEqual(expect.arrayContaining(["DEFAULT_SERVICE_NAME", "DEFAULT_DARWIN_LABEL"]));
  });

  it("#205 4 命令工具的源码里没有自己写的默认服务名、macOS 标签、单元文件名", () => {
    const cliFiles = productionFiles(join(REPO_ROOT, "apps/cli/src"));
    expect(matching(cliFiles, /(["'`])(?:orca-board|io\.orca-board\.server|orca-board\.service|io\.orca-board\.server\.plist)\1/u)).toEqual([]);
  });

  it("#205 4 后台的源码里没有自己写的 macOS 标签、单元文件名", () => {
    const serverFiles = productionFiles(join(REPO_ROOT, "apps/server/src"));
    expect(matching(serverFiles, /(["'`])(?:io\.orca-board\.server|orca-board\.service|io\.orca-board\.server\.plist)\1/u)).toEqual([]);
  });

  it("#205 4 端口 47821 只在 host-runtime 里出现", () => {
    expect(matching(filesOutsideHostRuntime(), /\b47821\b/u)).toEqual([]);
  });

  it("#205 4 host-runtime 以外没有另写一份守门（判断函数、标记判断）", () => {
    const definition = new RegExp(`\\b(?:function\\s+(?:${GUARD_EXPORTS.join("|")})\\b|(?:const|let|var)\\s+(?:${GUARD_EXPORTS.join("|")})\\s*[=:])`, "u");
    expect(matching(filesOutsideHostRuntime(), definition)).toEqual([]);
  });
});

describe("#205 4 后台和命令工具从 @orca-board/host-runtime 引守门", () => {
  it("#205 4 命令工具（apps/cli/src）有源码从 @orca-board/host-runtime 引守门（判断函数、标记，或定义它们的文件导出的别的函数）", () => {
    expect(importsGuard(productionFiles(join(REPO_ROOT, "apps/cli/src"))).length).toBeGreaterThan(0);
  });

  it("#205 4 后台（apps/server/src）有源码从 @orca-board/host-runtime 引守门（判断函数、标记，或定义它们的文件导出的别的函数）", () => {
    expect(importsGuard(productionFiles(join(REPO_ROOT, "apps/server/src"))).length).toBeGreaterThan(0);
  });
});

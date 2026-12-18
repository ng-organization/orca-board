// #306 验收测试：.dependency-cruiser.mjs 与 .gitignore 对齐，排除 dist/ 与 coverage/ 产物目录，
// 同时保持源码扫描范围不缩、全部依赖规则照常生效、不误伤仅包含 dist/coverage 字样的正常源码文件。
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  cruise,
  type ICruiseOptions,
  type ICruiseResult,
} from "dependency-cruiser";
import extractDepcruiseOptions from "dependency-cruiser/config-utl/extract-depcruise-options";
import { beforeAll, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const DEPCRUISE_CONFIG = join(REPO_ROOT, ".dependency-cruiser.mjs");
const BASE_TARGETS = ["apps", "packages", "tools"] as const;

let baseCruiseOptions: ICruiseOptions | undefined;

beforeAll(async () => {
  baseCruiseOptions = await extractDepcruiseOptions(DEPCRUISE_CONFIG);
});

async function createMinimalWorkspace(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "orca-deps-ignore-dist-"));
  await Promise.all([
    mkdir(join(tempDir, "apps"), { recursive: true }),
    mkdir(join(tempDir, "packages"), { recursive: true }),
    mkdir(join(tempDir, "tools"), { recursive: true }),
    writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "fixture-root", private: true, type: "module" }),
    ),
    writeFile(
      join(tempDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          target: "es2024",
          strict: true,
          noEmit: true,
        },
        include: ["apps/**/*.ts", "packages/**/*.ts", "tools/**/*.ts"],
      }),
    ),
  ]);

  await Promise.all(
    Object.entries(files).map(async ([relPath, content]) => {
      const fullPath = join(tempDir, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }),
  );
  return tempDir;
}

async function cruiseTempDir(
  files: Readonly<Record<string, string>>,
  targets: readonly string[] = BASE_TARGETS,
): Promise<ICruiseResult> {
  if (baseCruiseOptions === undefined) {
    throw new Error("未初始化 dependency-cruiser 配置");
  }
  const tempDir = await createMinimalWorkspace(files);
  try {
    const canonicalBaseDir = await realpath(tempDir);
    const options: ICruiseOptions = {
      ...baseCruiseOptions,
      baseDir: canonicalBaseDir,
      tsConfig: { fileName: join(canonicalBaseDir, "tsconfig.json") },
      validate: true,
    };
    const cruised = await cruise([...targets], options);
    if (typeof cruised.output === "string") {
      throw new Error("预期 cruise 返回结构化结果对象，实际返回了字符串");
    }
    return cruised.output;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function localModuleSources(result: ICruiseResult): string[] {
  return result.modules
    .filter(
      (m) =>
        m.coreModule !== true &&
        m.couldNotResolve !== true &&
        !m.source.split("/").includes("node_modules"),
    )
    .map((m) => m.source)
    .sort();
}

it("标准 1：忽略 dist/ 与 coverage/ 产物且正常源码扫描范围不缩", async () => {
  const result = await cruiseTempDir(
    {
      "apps/board/src/entry.ts": 'export const boardEntry = "ok";\n',
      "packages/contract/src/sample.ts": 'export const contractSample = "ok";\n',
      "tools/quality/sample.ts": 'export const qualitySample = "ok";\n',
      "apps/board/dist/assets/index-repro.js": 'export const builtBoard = "repro";\n',
      "packages/contract/dist/index.js": 'export const builtContract = "repro";\n',
      "apps/board/coverage/lcov-report/index.js": 'export const boardCoverage = "repro";\n',
      "coverage/lcov-report/prettify.js": 'export const rootCoverage = "repro";\n',
    },
    [...BASE_TARGETS, "coverage"],
  );

  const sources = localModuleSources(result);
  expect(sources).toEqual([
    "apps/board/src/entry.ts",
    "packages/contract/src/sample.ts",
    "tools/quality/sample.ts",
  ]);
  expect(sources.some((s) => /(?:^|\/)(?:dist|coverage)(?:\/|$)/u.test(s))).toBe(false);
  expect(result.summary.violations).toEqual([]);
});

it("标准 2：存在 dist/ 构建产物时仍不放松源码依赖边界检查", async () => {
  const result = await cruiseTempDir({
    "apps/board/src/entry.ts": 'export const boardEntry = "ok";\n',
    "apps/board/src/bad.ts":
      'import { readFileSync } from "node:fs";\nexport const leaked = typeof readFileSync;\n',
    "apps/board/dist/assets/index-repro.js": 'export const builtBoard = "repro";\n',
  });

  const violations = result.summary.violations;
  expect(violations.length).toBeGreaterThan(0);
  expect(
    violations.some(
      (v) => v.from === "apps/board/src/bad.ts" && v.rule.name === "board-no-node-core",
    ),
  ).toBe(true);
});

it("标准 3：不误伤名称仅包含 dist 或 coverage 字样的正常源码文件", async () => {
  const result = await cruiseTempDir({
    "apps/board/src/distribution.ts": 'export const distribution = "ok";\n',
    "apps/board/src/dist.ts": 'export const distModule = "ok";\n',
    "packages/contract/src/distributed/metric.ts": "export const metric = 1;\n",
    "tools/quality/coverage-helper.ts": 'export const coverageHelper = "ok";\n',
    "tools/quality/coverage-utils/format.ts": 'export const formatCoverage = "ok";\n',
  });

  expect(localModuleSources(result)).toEqual([
    "apps/board/src/dist.ts",
    "apps/board/src/distribution.ts",
    "packages/contract/src/distributed/metric.ts",
    "tools/quality/coverage-helper.ts",
    "tools/quality/coverage-utils/format.ts",
  ]);
  expect(result.summary.violations).toEqual([]);
});

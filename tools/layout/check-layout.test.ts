import { expect, it } from "vitest";
import {
  ALLOWED_APPS,
  ALLOWED_PACKAGES,
  ALLOWED_ROOT_DIRS,
  ALLOWED_ROOT_FILES,
  GitTrackedFilesSchema,
  checkLayout,
  formatViolationReport,
  type LayoutCheckSource,
} from "./check-layout.ts";

const WORKSPACE_ENTRIES = [
  ["apps/board", "@orca-board/board"],
  ["apps/cli", "@orca-board/cli"],
  ["apps/server", "@orca-board/server"],
  ["packages/charters", "@orca-board/charters"],
  ["packages/contract", "@orca-board/contract"],
  ["packages/host-runtime", "@orca-board/host-runtime"],
  ["packages/i18n", "@orca-board/i18n"],
  ["packages/leak-scan", "@orca-board/leak-scan"],
  ["packages/outbound-args", "@orca-board/outbound-args"],
] as const;

const BASE_TRACKED_FILES: readonly string[] = [
  ".dependency-cruiser.mjs",
  ".githooks/pre-commit",
  ".github/workflows/ci.yml",
  ".gitignore",
  ".gitleaks.toml",
  ".node-version",
  "AGENTS.md",
  "CLAUDE.md",
  "GLOSSARY.md",
  "apps/board/package.json",
  "apps/board/src/index.ts",
  "apps/board/tsconfig.json",
  "apps/cli/package.json",
  "apps/cli/src/index.ts",
  "apps/server/package.json",
  "apps/server/src/index.ts",
  "docs/decisions.md",
  "eslint.config.ts",
  "package.json",
  "packages/charters/package.json",
  "packages/charters/src/index.ts",
  "packages/contract/package.json",
  "packages/contract/src/index.ts",
  "packages/host-runtime/package.json",
  "packages/host-runtime/src/index.ts",
  "packages/i18n/package.json",
  "packages/i18n/src/index.ts",
  "packages/leak-scan/package.json",
  "packages/leak-scan/src/index.ts",
  "packages/outbound-args/package.json",
  "packages/outbound-args/src/index.ts",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tools/check-layout.ts",
  "tsconfig.base.json",
  "tsconfig.json",
  "vitest.config.ts",
];

function makePackageJsonText(name: string, exports?: Record<string, string>): string {
  return JSON.stringify({
    name,
    private: true,
    type: "module",
    ...(exports !== undefined ? { exports } : {}),
  });
}

function makeValidRepoFixture(overrides?: {
  readonly extraTrackedFiles?: readonly string[];
  readonly packageJsonOverrides?: Readonly<Record<string, string | null>>;
}): LayoutCheckSource {
  const packageJsons = new Map<string, string>(
    WORKSPACE_ENTRIES.map(([dir, name]) => [
      `${dir}/package.json`,
      makePackageJsonText(name, { ".": "./src/index.ts" }),
    ]),
  );
  if (overrides?.packageJsonOverrides !== undefined) {
    for (const [key, value] of Object.entries(overrides.packageJsonOverrides)) {
      if (value === null) packageJsons.delete(key);
      else packageJsons.set(key, value);
    }
  }
  const baseFiles = BASE_TRACKED_FILES.filter(
    (filePath) => !filePath.endsWith("/package.json") || packageJsons.has(filePath),
  );
  const allFiles = [...baseFiles, ...(overrides?.extraTrackedFiles ?? [])];
  return {
    listTrackedFiles: () => Promise.resolve(allFiles),
    readTrackedFileText: (filePath) => Promise.resolve(packageJsons.get(filePath) ?? null),
  };
}

it("白名单常量完整且无交叉冲突", () => {
  for (const dir of ALLOWED_ROOT_DIRS) {
    expect(ALLOWED_ROOT_FILES.has(dir)).toBe(false);
  }
  expect([...ALLOWED_APPS].sort()).toEqual(["board", "cli", "server"]);
  expect([...ALLOWED_PACKAGES].sort()).toEqual([
    "charters",
    "contract",
    "host-runtime",
    "i18n",
    "leak-scan",
    "outbound-args",
  ]);
});

it("合规的目录骨架与 exports 配置全部放行", async () => {
  const result = await checkLayout(makeValidRepoFixture());
  expect(result.ok).toBe(true);
  expect(result.violations).toEqual([]);
  expect(result.checkedFiles).toBeGreaterThan(0);
});

it("拦下根目录未登记的文件和目录，并写明该放哪", async () => {
  const result = await checkLayout(
    makeValidRepoFixture({
      extraTrackedFiles: [
        "stray.ts",
        "NOTES.md",
        "src/legacy.ts",
        "scripts/deploy.sh",
        "scratch/a.ts",
        "scratch/b.ts",
      ],
    }),
  );
  expect(result.ok).toBe(false);
  const report = formatViolationReport(result.violations);
  expect(report).toContain("stray.ts");
  expect(report).toContain("apps/");
  expect(report).toContain("NOTES.md");
  expect(report).toContain("docs/");
  expect(report).toContain("src/");
  expect(report).toContain("packages/");
  expect(report).toContain("scripts/");
  expect(report).toContain("tools/");
  expect(report).toContain("scratch/");
  expect(report).toContain("2 个文件");
});

it("拦下把已登记目录名当根目录文件，或把已登记文件名当目录", async () => {
  const result = await checkLayout(
    makeValidRepoFixture({ extraTrackedFiles: ["apps", "README.md/nested.md"] }),
  );
  expect(result.ok).toBe(false);
  const report = formatViolationReport(result.violations);
  expect(report).toContain("apps");
  expect(report).toContain("README.md/");
});

it("拦下 apps/ 与 packages/ 下未登记的包目录或游离文件，并写明已登记清单", async () => {
  const result = await checkLayout(
    makeValidRepoFixture({
      extraTrackedFiles: [
        "apps/README.md",
        "apps/worker/src/index.ts",
        "packages/notes.md",
        "packages/utils/src/index.ts",
      ],
    }),
  );
  expect(result.ok).toBe(false);
  const report = formatViolationReport(result.violations);
  expect(report).toContain("apps/README.md");
  expect(report).toContain("apps/worker/");
  expect(report).toContain("apps/server");
  expect(report).toContain("packages/notes.md");
  expect(report).toContain("packages/utils/");
  expect(report).toContain("packages/contract");
  expect(report).toContain("packages/host-runtime");
  expect(report).toContain("packages/outbound-args");
});

it("拦下子包 package.json 缺少 exports、暴露多入口、使用通配符或入口文件不存在", async () => {
  const result = await checkLayout(
    makeValidRepoFixture({
      packageJsonOverrides: {
        "apps/server/package.json": makePackageJsonText("@orca-board/server"),
        "apps/cli/package.json": makePackageJsonText("@orca-board/cli", {
          ".": "./src/index.ts",
          "./internal": "./src/internal.ts",
        }),
        "packages/contract/package.json": makePackageJsonText("@orca-board/contract", {
          ".": "./src/*.ts",
        }),
        "packages/i18n/package.json": makePackageJsonText("@orca-board/i18n", {
          ".": "./src/missing.ts",
        }),
      },
    }),
  );
  expect(result.ok).toBe(false);
  const report = formatViolationReport(result.violations);
  expect(report).toContain("apps/server/package.json");
  expect(report).toContain("apps/cli/package.json");
  expect(report).toContain("packages/contract/package.json");
  expect(report).toContain("packages/i18n/package.json");
  expect(report).toContain("exports");
});

it("拦下非 *.test.* 的测试后缀（如 *.spec.*）与 packages/i18n/ 下未登记目录/文件", async () => {
  const result = await checkLayout(
    makeValidRepoFixture({
      extraTrackedFiles: [
        "packages/i18n/src/never-runs.spec.ts",
        "packages/contract/src/leak.spec.ts",
        "packages/i18n/stray.ts",
        "packages/i18n/extra/foo.ts",
      ],
    }),
  );
  expect(result.ok).toBe(false);
  const report = formatViolationReport(result.violations);
  expect(report).toContain("packages/i18n/src/never-runs.spec.ts");
  expect(report).toContain("packages/contract/src/leak.spec.ts");
  expect(report).toContain("*.test.");
  expect(report).toContain("packages/i18n/stray.ts");
  expect(report).toContain("packages/i18n/extra/foo.ts");
});

it("仅针对 @orca-board/contract 白名单放行 ./session-quota-leaf，其他子路径与其他子包一律拦下", async () => {
  const allowedResult = await checkLayout(
    makeValidRepoFixture({
      extraTrackedFiles: ["packages/contract/src/quota/session-quota-record.ts"],
      packageJsonOverrides: {
        "packages/contract/package.json": makePackageJsonText("@orca-board/contract", {
          ".": "./src/index.ts",
          "./session-quota-leaf": "./src/quota/session-quota-record.ts",
        }),
      },
    }),
  );
  expect(allowedResult.ok).toBe(true);
  expect(allowedResult.violations).toEqual([]);

  const untrackedLeafResult = await checkLayout(
    makeValidRepoFixture({
      packageJsonOverrides: {
        "packages/contract/package.json": makePackageJsonText("@orca-board/contract", {
          ".": "./src/index.ts",
          "./session-quota-leaf": "./src/quota/session-quota-record.ts",
        }),
      },
    }),
  );
  expect(untrackedLeafResult.ok).toBe(false);
  expect(formatViolationReport(untrackedLeafResult.violations)).toContain(
    'exports["./session-quota-leaf"]',
  );

  const otherSubpathResult = await checkLayout(
    makeValidRepoFixture({
      extraTrackedFiles: [
        "packages/contract/src/quota/other.ts",
        "packages/host-runtime/src/quota/session-quota-record.ts",
      ],
      packageJsonOverrides: {
        "packages/contract/package.json": makePackageJsonText("@orca-board/contract", {
          ".": "./src/index.ts",
          "./other": "./src/quota/other.ts",
        }),
        "packages/host-runtime/package.json": makePackageJsonText("@orca-board/host-runtime", {
          ".": "./src/index.ts",
          "./session-quota-leaf": "./src/quota/session-quota-record.ts",
        }),
      },
    }),
  );
  expect(otherSubpathResult.ok).toBe(false);
  const blockedPaths = otherSubpathResult.violations.map((v) => v.path);
  expect(blockedPaths).toContain("packages/contract/package.json");
  expect(blockedPaths).toContain("packages/host-runtime/package.json");
  const otherSubpathReport = formatViolationReport(otherSubpathResult.violations);
  expect(otherSubpathReport).toContain("./session-quota-leaf");
  expect(otherSubpathReport).toContain("./src/quota/session-quota-record.ts");
});

it("拦下 @orca-board/contract 的 ./session-quota-leaf 指向非白名单目标文件", async () => {
  const wrongTargetResult = await checkLayout(
    makeValidRepoFixture({
      extraTrackedFiles: ["packages/contract/src/quota/other.ts"],
      packageJsonOverrides: {
        "packages/contract/package.json": makePackageJsonText("@orca-board/contract", {
          ".": "./src/index.ts",
          "./session-quota-leaf": "./src/quota/other.ts",
        }),
      },
    }),
  );
  expect(wrongTargetResult.ok).toBe(false);
  const wrongTargetReport = formatViolationReport(wrongTargetResult.violations);
  expect(wrongTargetReport).toContain('exports["./session-quota-leaf"]');
  expect(wrongTargetReport).toContain("./src/quota/session-quota-record.ts");
});

it("GitTrackedFilesSchema 拒绝绝对路径和 .. 越界路径", () => {
  expect(() => GitTrackedFilesSchema.parse(["/etc/passwd"])).toThrow();
  expect(() => GitTrackedFilesSchema.parse(["../outside.ts"])).toThrow();
  expect(() => GitTrackedFilesSchema.parse(["apps\\server\\a.ts"])).toThrow();
});

// #633 / #670 真实仓库看板构建插件单一入口整仓核对（e2e 20 秒档，对齐 tools/quality/quality.deps.e2e.test.ts）：
// apps/、packages/、tools/ 下除 apps/board/vite.config.ts 外没有任何文件引用 @vitejs/plugin-react 或 @tailwindcss/vite，且全仓零 error 违规。
import { join } from "node:path";
import { cruise } from "dependency-cruiser";
import extractDepcruiseOptions from "dependency-cruiser/config-utl/extract-depcruise-options";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../fixtures/check-deps-fixture.ts";

const BOARD_VITE_CONFIG_REL = "apps/board/vite.config.ts";
const RESTRICTED_PACKAGES = ["@vitejs/plugin-react", "@tailwindcss/vite"] as const;

function matchesRestrictedPackage(target: string, pkg: string): boolean {
  return (
    target === pkg ||
    target.startsWith(`${pkg}/`) ||
    target.includes(`/${pkg}/`) ||
    target.endsWith(`/${pkg}`)
  );
}

describe("real repository board vite plugin usage", () => {
  it("only apps/board/vite.config.ts imports @vitejs/plugin-react or @tailwindcss/vite and check:deps has zero errors", async () => {
    const baseDepcruiseOptions = await extractDepcruiseOptions(
      join(REPO_ROOT, ".dependency-cruiser.mjs"),
    );
    const cruised = await cruise(["apps", "packages", "tools"], {
      ...baseDepcruiseOptions,
      baseDir: REPO_ROOT,
      tsConfig: { fileName: join(REPO_ROOT, "tsconfig.json") },
      validate: true,
    });
    if (typeof cruised.output === "string") {
      throw new Error("预期 cruise 返回结构化结果对象，实际返回了字符串");
    }

    const offenders = cruised.output.modules
      .filter(
        (mod) =>
          mod.source !== BOARD_VITE_CONFIG_REL &&
          mod.dependencies.some((dep) =>
            RESTRICTED_PACKAGES.some(
              (pkg) =>
                matchesRestrictedPackage(dep.module, pkg) ||
                matchesRestrictedPackage(dep.resolved, pkg),
            ),
          ),
      )
      .map((mod) => mod.source)
      .sort();

    const boardConfig = cruised.output.modules.find(
      (mod) => mod.source === BOARD_VITE_CONFIG_REL,
    );
    const boardConfigImportsReact =
      boardConfig?.dependencies.some(
        (dep) => dep.module === "@vitejs/plugin-react",
      ) ?? false;
    const errorViolations = cruised.output.summary.violations.filter(
      (violation) => violation.rule.severity === "error",
    );

    expect(offenders).toEqual([]);
    expect(boardConfigImportsReact).toBe(true);
    expect(errorViolations).toEqual([]);
  });
});

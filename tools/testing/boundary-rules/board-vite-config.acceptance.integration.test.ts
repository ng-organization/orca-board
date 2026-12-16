// #633 验收预写（C1：看板只留一份构建配置，ADR 0025 约束 5）。
// 1. 对 apps/board 调用 Vite resolveConfig（build/production 与 serve/development，不传行内 plugins）：
//    configFile 指向 apps/board/vite.config.ts，且 @vitejs/plugin-react 注册的插件恰好只有一份。
// 2. .dependency-cruiser.mjs 新增规则：@vitejs/plugin-react 与 @tailwindcss/vite 只准 apps/board/vite.config.ts 引用；
//    其它位置（后台源码、后台测试、tools/ 脚本、看板源码）引用必须报 error 违规，apps/board/vite.config.ts 引用不报错。
// 3. 真实仓库核对：apps/、packages/、tools/ 下除 apps/board/vite.config.ts 外没有任何文件引用这两个包，且 check:deps 零违规。
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { cruise, type ICruiseOptions } from "dependency-cruiser";
import extractDepcruiseOptions from "dependency-cruiser/config-utl/extract-depcruise-options";
import { resolveConfig } from "vite";
import { beforeAll, describe, expect, it } from "vitest";
import {
  REPO_ROOT,
  cruiseTempWorkspace,
  initBaseCruiseOptions,
} from "../fixtures/check-deps-fixture.ts";

const BOARD_ROOT = join(REPO_ROOT, "apps/board");
const BOARD_VITE_CONFIG_REL = "apps/board/vite.config.ts";
const RESTRICTED_PACKAGES = ["@vitejs/plugin-react", "@tailwindcss/vite"] as const;
const FORBIDDEN_CALLERS = [
  "apps/server/src/some-build.ts",
  "apps/server/src/some-board.e2e.test.ts",
  "tools/release/packaging/some-build.ts",
  "apps/board/src/some.ts",
] as const;

const NODE_MODULES_STUBS: Readonly<Record<string, string>> = {
  "node_modules/@vitejs/plugin-react/package.json": JSON.stringify({
    name: "@vitejs/plugin-react",
    main: "index.js",
  }),
  "node_modules/@vitejs/plugin-react/index.js":
    "export default function react() { return []; }\n",
  "node_modules/@tailwindcss/vite/package.json": JSON.stringify({
    name: "@tailwindcss/vite",
    main: "index.js",
  }),
  "node_modules/@tailwindcss/vite/index.js":
    "export default function tailwindcss() { return []; }\n",
};

let baseDepcruiseOptions: ICruiseOptions | undefined;

beforeAll(async () => {
  await initBaseCruiseOptions();
  baseDepcruiseOptions = await extractDepcruiseOptions(
    join(REPO_ROOT, ".dependency-cruiser.mjs"),
  );
});

async function resolveBoardViteConfig(
  command: "build" | "serve",
  mode: "production" | "development",
) {
  const expectedConfigFile = join(await realpath(BOARD_ROOT), "vite.config.ts");
  const config = await resolveConfig(
    { root: BOARD_ROOT, logLevel: "silent" },
    command,
    mode,
  );
  const actualConfigFile =
    config.configFile === undefined ? undefined : await realpath(config.configFile);
  const reactBabelPlugins = config.plugins.filter(
    (plugin) => plugin.name === "vite:react-babel",
  );
  return {
    actualConfigFile,
    expectedConfigFile,
    reactPluginCount: reactBabelPlugins.length,
  };
}

function isRestrictedPackage(pkg: string, target: string): boolean {
  return (
    target === pkg ||
    target.startsWith(`${pkg}/`) ||
    target.includes(`/${pkg}/`) ||
    target.endsWith(`/${pkg}`)
  );
}

async function checkForbiddenCallers(pkg: string, withStubs: boolean) {
  const files: Record<string, string> = withStubs ? { ...NODE_MODULES_STUBS } : {};
  for (const caller of FORBIDDEN_CALLERS) {
    files[caller] = `import plugin from "${pkg}";\nexport const loaded = plugin;\n`;
  }
  const outcome = await cruiseTempWorkspace(files);
  const blockedCallers = FORBIDDEN_CALLERS.filter((caller) =>
    outcome.result.summary.violations.some(
      (violation) =>
        violation.from === caller &&
        violation.rule.severity === "error" &&
        isRestrictedPackage(pkg, violation.to),
    ),
  );
  return {
    failed: outcome.exitCode !== 0,
    blockedCallers,
  };
}

describe("board vite config resolution", () => {
  it("resolves apps/board build config from apps/board/vite.config.ts with exactly one React plugin", async () => {
    const resolved = await resolveBoardViteConfig("build", "production");
    expect(resolved.actualConfigFile).toBe(resolved.expectedConfigFile);
    expect(resolved.reactPluginCount).toBe(1);
  });

  it("resolves apps/board serve config from apps/board/vite.config.ts with exactly one React plugin", async () => {
    const resolved = await resolveBoardViteConfig("serve", "development");
    expect(resolved.actualConfigFile).toBe(resolved.expectedConfigFile);
    expect(resolved.reactPluginCount).toBe(1);
  });
});

describe("dependency-cruiser rule for board vite plugins", () => {
  it.each(RESTRICTED_PACKAGES)(
    "blocks %s imports outside apps/board/vite.config.ts (unresolved package specifiers)",
    async (pkg) => {
      const report = await checkForbiddenCallers(pkg, false);
      expect(report).toEqual({
        failed: true,
        blockedCallers: [...FORBIDDEN_CALLERS],
      });
    },
  );

  it.each(RESTRICTED_PACKAGES)(
    "blocks %s imports outside apps/board/vite.config.ts (resolved in node_modules)",
    async (pkg) => {
      const report = await checkForbiddenCallers(pkg, true);
      expect(report).toEqual({
        failed: true,
        blockedCallers: [...FORBIDDEN_CALLERS],
      });
    },
  );

  it("allows apps/board/vite.config.ts to import @vitejs/plugin-react and @tailwindcss/vite", async () => {
    const viteConfigSource = [
      'import react from "@vitejs/plugin-react";',
      'import tailwindcss from "@tailwindcss/vite";',
      "export default { plugins: [react(), tailwindcss()] };",
      "",
    ].join("\n");

    const unresolved = await cruiseTempWorkspace({
      [BOARD_VITE_CONFIG_REL]: viteConfigSource,
    });
    const resolved = await cruiseTempWorkspace({
      ...NODE_MODULES_STUBS,
      [BOARD_VITE_CONFIG_REL]: viteConfigSource,
    });

    expect(unresolved.exitCode).toBe(0);
    expect(unresolved.result.summary.violations).toEqual([]);
    expect(resolved.exitCode).toBe(0);
    expect(resolved.result.summary.violations).toEqual([]);
  });
});

describe("real repository board vite plugin usage", () => {
  it("only apps/board/vite.config.ts imports @vitejs/plugin-react or @tailwindcss/vite and check:deps has zero errors", async () => {
    if (baseDepcruiseOptions === undefined) {
      throw new Error("未初始化 dependency-cruiser 配置");
    }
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
                isRestrictedPackage(pkg, dep.module) ||
                isRestrictedPackage(pkg, dep.resolved),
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

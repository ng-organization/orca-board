import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runJscpd } from "jscpd";
import { afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  REPO_ROOT,
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";

const BIN_DIR = join(REPO_ROOT, "node_modules", ".bin");
const syntaxEslint = createSyntaxOnlyRepoEslint();
const tempDirs: string[] = [];

beforeAll(async () => {
  await warmRepoEslint(syntaxEslint);
});

interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runBin(
  binName: string,
  args: readonly string[],
  cwd: string,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    execFile(
      join(BIN_DIR, binName),
      args,
      { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolvePromise({ exitCode: 0, stdout, stderr });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        if (typeof error.code === "string") {
          rejectPromise(new Error(error.message, { cause: error }));
          return;
        }
        resolvePromise({ exitCode: code, stdout, stderr });
      },
    );
  });
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it("vitest.config.ts 锁死 retry: 0 与 allowOnly: false，且非零 retry 会被 ESLint 拦下", async () => {
  const loaded: unknown = await import(pathToFileURL(join(REPO_ROOT, "vitest.config.ts")).href);
  const config = z.object({
    test: z.object({
      retry: z.number(),
      allowOnly: z.boolean(),
      coverage: z.object({ provider: z.string() }),
    }),
  }).parse(Reflect.get(loaded ?? {}, "default"));
  expect(config.test.retry).toBe(0);
  expect(config.test.allowOnly).toBe(false);
  expect(config.test.coverage.provider).toBe("v8");

  const badConfig = [
    "import { defineConfig } from \"vitest/config\";",
    "export default defineConfig({ test: { retry: 2, allowOnly: false } });",
    "",
  ].join("\n");
  const rules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badConfig,
    "vitest.config.ts",
  );
  expect(rules).toContain("orca/no-test-retry");
});

it("复现调研坑 2：v8 ignore 注释能绕过覆盖率门槛，但会被本仓 ESLint 规则拦下", async () => {
  const dir = await createTempDir("orca-cov-pitfall-");
  const targetCode = [
    "export function pick(flag: boolean): number {",
    "  /* v8 ignore if -- @preserve */",
    "  if (flag) {",
    "    return 1;",
    "  }",
    "  return 2;",
    "}",
    "",
  ].join("\n");
  await writeFile(join(dir, "sample.ts"), targetCode, "utf8");
  await writeFile(
    join(dir, "sample.test.ts"),
    'import { expect, it } from "vitest";\nimport { pick } from "./sample.ts";\nit("half", () => { expect(pick(false)).toBe(2); });\n',
    "utf8",
  );
  await writeFile(
    join(dir, "vitest.config.ts"),
    [
      'import { defineConfig } from "vitest/config";',
      "export default defineConfig({",
      "  test: {",
      '    include: ["sample.test.ts"],',
      "    coverage: {",
      '      provider: "v8",',
      '      include: ["sample.ts"],',
      "      thresholds: { branches: 100, lines: 100 },",
      "    },",
      "  },",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  const covResult = await runBin(
    "vitest",
    ["run", "--config", join(dir, "vitest.config.ts"), "--coverage"],
    dir,
  );
  expect(covResult.exitCode).toBe(0);

  const ruleIds = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    targetCode,
    "packages/contract/src/index.ts",
  );
  expect(ruleIds).toContain("orca/no-coverage-ignore-comment");
});

it("jscpd：最小样例存在复制粘贴时失败，消除重复后通过", async () => {
  const dir = await createTempDir("orca-jscpd-");
  const duplicatedBlock = [
    "export function compute(items: readonly number[]): number {",
    "  let acc = 0;",
    "  for (const item of items) {",
    "    if (item > 10) {",
    "      acc += item * 2;",
    "    } else if (item > 0) {",
    "      acc += item + 1;",
    "    } else {",
    "      acc -= 1;",
    "    }",
    "  }",
    "  return acc;",
    "}",
    "",
  ].join("\n");
  await writeFile(join(dir, "a.ts"), duplicatedBlock, "utf8");
  await writeFile(join(dir, "b.ts"), duplicatedBlock, "utf8");

  const configPath = join(REPO_ROOT, "tools", "quality", "jscpd.json");
  const bad = runJscpd(["--config", configPath, dir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  expect(bad.status).not.toBe(0);

  await writeFile(join(dir, "b.ts"), "export const uniqueFlag = true;\n", "utf8");
  const good = runJscpd(["--config", configPath, dir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  expect(good.status).toBe(0);
});

it("knip：最小样例存在死文件与未用导出时失败，清理后通过", async () => {
  const dir = await createTempDir("orca-knip-");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "knip-sample", type: "module", main: "./entry.ts" }),
    "utf8",
  );
  await writeFile(
    join(dir, "entry.ts"),
    'import { used } from "./helper.ts";\nexport const out = used();\n',
    "utf8",
  );
  await writeFile(
    join(dir, "helper.ts"),
    "export function used(): number { return 1; }\nexport function unused(): number { return 2; }\n",
    "utf8",
  );
  await writeFile(join(dir, "dead.ts"), "export const ghost = 42;\n", "utf8");

  const bad = await runBin("knip", [], dir);
  expect(bad.exitCode).not.toBe(0);
  expect(bad.stdout).toContain("dead.ts");
  expect(bad.stdout).toContain("unused");

  await rm(join(dir, "dead.ts"));
  await writeFile(join(dir, "helper.ts"), "export function used(): number { return 1; }\n", "utf8");
  const good = await runBin("knip", [], dir);
  expect(good.exitCode).toBe(0);
});

it("第 4 条：knip 用本仓配置时，只按文件名找到的小文件和它引的文件不报，旁边没人用的普通文件照旧报", async () => {
  const dir = await createTempDir("orca-knip-parts-");
  const partFiles = [
    "packages/contract/src/work-groups/watchdog.part.ts",
    "packages/i18n/zh-CN/watchdog.part.ts",
    "packages/i18n/en/watchdog.part.ts",
    "apps/server/src/service/watchdog.part.ts",
    "apps/server/src/api/watchdog.part.ts",
    "apps/server/src/adapters/sqlite/migrations/0019-watchdog.part.ts",
  ];
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "knip-parts", private: true, type: "module", workspaces: ["apps/*", "packages/*"] }),
    "tools/quality/knip.json": await readFile(join(REPO_ROOT, "tools", "quality", "knip.json"), "utf8"),
  };
  for (const pkg of ["packages/contract", "packages/i18n", "apps/server"]) {
    files[`${pkg}/package.json`] = JSON.stringify({ name: pkg.replace("/", "-"), type: "module", exports: { ".": "./src/index.ts" } });
    files[`${pkg}/src/index.ts`] = "export const entry = 1;\n";
  }
  for (const file of partFiles) {
    files[file] = 'import { value } from "./used-by-part.ts";\nexport const part = { value };\n';
    files[join(dirname(file), "used-by-part.ts")] = "export const value = 1;\n";
    files[join(dirname(file), "ghost.ts")] = "export const ghost = 1;\n";
  }
  await Promise.all(
    Object.entries(files).map(async ([file, text]) => {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), text, "utf8");
    }),
  );

  const { exitCode, stdout } = await runBin("knip", ["--config", "tools/quality/knip.json"], dir);
  expect(exitCode).not.toBe(0);
  const reported = [...new Set(stdout.match(/(?:apps|packages)\/\S+\.ts/gu) ?? [])].sort();
  expect(reported).toEqual(partFiles.map((file) => join(dirname(file), "ghost.ts")).sort());
});

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ESLint, type Linter } from "eslint";
import { compareCodeUnitOrder, formatUnknownError, runCliIfMain } from "../check-shared.ts";
import {
  DEFAULT_LINT_BATCH_RULES,
  resolveLintBatches,
  validateBatchPlan,
} from "./lint-batches.ts";
import { classifyLintCliArgs } from "./lint-cli-args.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const repoRequire = createRequire(import.meta.url);
const ALWAYS_SKIPPED_WALK_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);

function collectCandidateFiles(repoRoot: string, currentDir = repoRoot, out: string[] = []): string[] {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (ALWAYS_SKIPPED_WALK_DIRS.has(entry.name)) {
        continue;
      }
      collectCandidateFiles(repoRoot, join(currentDir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(relative(repoRoot, join(currentDir, entry.name)).split("\\").join("/"));
    }
  }
  return out;
}

function isFlatConfigList(value: unknown): value is Linter.Config[] {
  return Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null);
}

async function loadRepoEslintConfig(repoRoot: string): Promise<Linter.Config[]> {
  const configPath = join(repoRoot, "eslint.config.ts");
  const loaded: unknown = await import(pathToFileURL(configPath).href);
  const candidate: unknown =
    typeof loaded === "object" && loaded !== null && "default" in loaded ? loaded.default : loaded;
  if (!isFlatConfigList(candidate)) {
    throw new Error("eslint.config.ts 默认导出不是 Flat Config 数组");
  }
  return candidate;
}

async function listLintableRepoFiles(repoRoot: string): Promise<string[]> {
  const candidates = collectCandidateFiles(repoRoot).sort(compareCodeUnitOrder);
  // 保持 overrideConfigFile: true + baseConfig 以满足 orca/no-unbounded-test-compile（本函数只算配置、不起类型服务）。
  const baseConfig = await loadRepoEslintConfig(repoRoot);
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: true, baseConfig });
  const lintable: string[] = [];
  for (const file of candidates) {
    const config: unknown = await eslint.calculateConfigForFile(join(repoRoot, file));
    if (config !== undefined) {
      lintable.push(file);
    }
  }
  return lintable;
}

function resolveEslintBin(): string {
  const eslintPkgPath = repoRequire.resolve("eslint/package.json");
  const binPath = join(dirname(eslintPkgPath), "bin/eslint.js");
  if (!existsSync(binPath)) {
    throw new Error(`找不到 ESLint 可执行入口：${binPath}`);
  }
  return binPath;
}

function runEslintSubprocess(cwd: string, eslintBin: string, args: readonly string[]): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [eslintBin, ...args], {
      cwd,
      env: process.env,
      stdio: "inherit",
    });

    child.on("error", (error) => {
      rejectPromise(new Error(`启动 eslint 子进程失败：${formatUnknownError(error)}`, { cause: error }));
    });

    child.on("close", (code, signal) => {
      if (code !== null) {
        resolvePromise(code);
        return;
      }
      process.stderr.write(`eslint 子进程被信号 ${signal ?? "UNKNOWN"} 终止。\n`);
      resolvePromise(1);
    });
  });
}

async function runBatchedLint(repoRoot: string, extraFlags: readonly string[]): Promise<number> {
  const lintableFiles = await listLintableRepoFiles(repoRoot);
  const batches = resolveLintBatches(lintableFiles, DEFAULT_LINT_BATCH_RULES);
  const validation = validateBatchPlan(lintableFiles, batches);
  if (!validation.ok) {
    process.stderr.write(`${validation.message}\n`);
    return validation.exitCode;
  }

  const eslintBin = resolveEslintBin();
  process.stderr.write(
    `[lint] 覆盖校验通过：${String(lintableFiles.length)} 个待检查文件全部归入 ${String(batches.length)} 个批次（零遗漏、零重复）。\n`,
  );

  let maxExitCode = 0;
  for (const batch of batches) {
    const startedAt = Date.now();
    process.stderr.write(`[lint] 开始批次 ${batch.name}（${String(batch.fileCount)} 个文件）\n`);
    const exitCode = await runEslintSubprocess(repoRoot, eslintBin, [...extraFlags, "--max-warnings=0", ...batch.targets]);
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    if (exitCode !== 0) {
      process.stderr.write(`[lint] 批次 ${batch.name} 失败（退出码 ${String(exitCode)}，耗时 ${elapsedSec}s）\n`);
      if (exitCode > maxExitCode) {
        maxExitCode = exitCode;
      }
    } else {
      process.stderr.write(`[lint] 完成批次 ${batch.name}（耗时 ${elapsedSec}s）\n`);
    }
  }

  return maxExitCode;
}

async function runCli(): Promise<void> {
  const plan = classifyLintCliArgs(process.argv.slice(2));
  const callerCwd = process.cwd();
  switch (plan.kind) {
    case "error":
      process.stderr.write(`${plan.message}\n`);
      process.exitCode = plan.exitCode;
      return;
    case "utility":
      process.exitCode = await runEslintSubprocess(callerCwd, resolveEslintBin(), plan.args);
      return;
    case "explicit-targets": {
      if (plan.paths.length === 0) {
        process.stderr.write("Lint 参数错误：显式目标模式缺少文件路径。\n");
        process.exitCode = 2;
        return;
      }
      const args = [...plan.flags, "--max-warnings=0", ...(plan.hasTerminator ? ["--"] : []), ...plan.paths];
      process.exitCode = await runEslintSubprocess(callerCwd, resolveEslintBin(), args);
      return;
    }
    case "batched":
      process.exitCode = await runBatchedLint(REPO_ROOT, plan.extraFlags);
      return;
  }
}

runCliIfMain(import.meta.url, "分批 ESLint 检查", runCli);

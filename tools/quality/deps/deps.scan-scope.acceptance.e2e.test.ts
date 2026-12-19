// #248（#239 拆出的 239-1）验收预写：标准 2「扫的范围不缩」，依赖检查（dependency-cruiser）这一份。
// 用 pnpm run check:deps 同一个命令行、同一份 .dependency-cruiser.mjs、同样的 apps packages tools 三个目标，
// 只把输出换成 json 写到临时文件，然后核对：
// - 模块：扫到的本地模块，正好是 git ls-files（已跟踪和未跟踪、不含被忽略）里 apps/ packages/ tools/ 下的
//   .ts .tsx .mts .cts .js .jsx .mjs .cjs 文件，一个不少、一个不多；
// - 依赖：每个本地模块里，TypeScript 自带的词法扫描（ts.preProcessFile，会跳过注释和字符串）找到的每个
//   import / export … from / import type / 动态 import / require，都出现在 depcruise 记下的这个模块的依赖里；
// - 规则：用到的规则正好是 .dependency-cruiser.mjs 里 forbidden 的全部规则，且没有违规。
// 这条在主干上就该过：它守的是「改快了以后扫的范围跟原来一样」，不是「先写成跑不过」。
// 放在 e2e：它真跑一遍全仓 depcruise，慢机器上耗时跟被提速的那条测试同量级。
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import ts from "typescript";
import { expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TARGETS = ["apps", "packages", "tools"] as const;
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

const CruiseOutputSchema = z.object({
  modules: z.array(
    z.object({
      source: z.string(),
      coreModule: z.boolean().optional(),
      couldNotResolve: z.boolean().optional(),
      dependencies: z.array(z.object({ module: z.string() })),
    }),
  ),
  summary: z.object({
    totalCruised: z.number(),
    violations: z.array(z.unknown()),
    ruleSetUsed: z.object({ forbidden: z.array(z.object({ name: z.string() })).optional() }),
  }),
});

const ConfigSchema = z.object({ default: z.object({ forbidden: z.array(z.object({ name: z.string() })) }) });

interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(command: string, args: readonly string[]): Promise<Run> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(command, args, { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) {
        resolveRun({ exitCode: 0, stdout, stderr });
        return;
      }
      if (typeof error.code === "number") {
        resolveRun({ exitCode: error.code, stdout, stderr });
        return;
      }
      rejectRun(new Error(`${command} 没跑起来：${error.message}`, { cause: error }));
    });
  });
}

async function cruiseRepo(): Promise<z.infer<typeof CruiseOutputSchema>> {
  const outDir = await mkdtemp(join(tmpdir(), "orca-deps-scope-"));
  try {
    const outFile = join(outDir, "cruise.json");
    const cruised = await run(join(REPO_ROOT, "node_modules", ".bin", "depcruise"), [
      "--config",
      join(REPO_ROOT, ".dependency-cruiser.mjs"),
      "--output-type",
      "json",
      "--output-to",
      outFile,
      ...TARGETS,
    ]);
    expect({ exitCode: cruised.exitCode, stderr: cruised.stderr.trim() }).toEqual({ exitCode: 0, stderr: "" });
    return parseJson(await readFile(outFile, "utf8"), CruiseOutputSchema);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

async function listedSourceFiles(): Promise<string[]> {
  const listed = await run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...TARGETS]);
  expect(listed.exitCode).toBe(0);
  return [...new Set(listed.stdout.split("\0").filter((p) => SOURCE_EXT.test(p)))].sort();
}

function withoutNodePrefix(specifier: string): string {
  return specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
}

it("依赖检查在真实仓库上扫到的模块、记下的依赖、用到的规则，跟按 git ls-files、TypeScript 词法扫描和配置独立算出来的一致", async () => {
  const configModule: unknown = await import(pathToFileURL(join(REPO_ROOT, ".dependency-cruiser.mjs")).href);
  const [output, listed] = await Promise.all([cruiseRepo(), listedSourceFiles()]);

  const local = output.modules.filter(
    (m) => m.coreModule !== true && m.couldNotResolve !== true && !m.source.split("/").includes("node_modules"),
  );
  const localInTargets = local.filter((m) => TARGETS.some((t) => m.source.startsWith(`${t}/`)));
  expect(localInTargets.map((m) => m.source).sort()).toEqual(listed);
  expect(listed.length).toBeGreaterThan(500);

  const texts = await Promise.all(localInTargets.map((m) => readFile(join(REPO_ROOT, m.source), "utf8")));
  const missedImports = localInTargets.flatMap((m, index) => {
    const recorded = new Set(m.dependencies.map((d) => withoutNodePrefix(d.module)));
    return ts
      .preProcessFile(texts[index] ?? "", true, true)
      .importedFiles.filter((imported) => !recorded.has(withoutNodePrefix(imported.fileName)))
      .map((imported) => `${m.source} → ${imported.fileName}`);
  });
  expect(missedImports).toEqual([]);

  const configured = ConfigSchema.parse(configModule).default.forbidden.map((r) => r.name).sort();
  const used = (output.summary.ruleSetUsed.forbidden ?? []).map((r) => r.name).sort();
  expect(used).toEqual(configured);
  expect(configured.length).toBeGreaterThan(0);
  expect(output.summary.totalCruised).toBe(output.modules.length);
  expect(output.summary.violations).toEqual([]);
});

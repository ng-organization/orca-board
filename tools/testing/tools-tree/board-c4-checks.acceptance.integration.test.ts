// #657 验收预写（集成测试：真实 ESLint、真实检查命令）。测试假定的约定，只认外面看得到的行为：
// 1. 标准 1：仓库 eslint.config.ts 的默认导出（经 tools/testing/fixtures/eslint-runner.ts 只看语法地加载）
//    对 apps/board/src/ 下任意 .ts/.tsx（含不在旧清单里的新目录与 src 根）开启 no-unknown-classes（error 级）。
// 2. 标准 2：package.json 的 check:style-tokens 命令沿用现有的 `--root <目录>` 参数检查临时目录；
//    在仓库根目录不带参数运行时通过。
// 3. 标准 3（新加 .css 必须报）要复制仓库并跑 check 的全部组成命令，超出本层 5 秒限时，放在同名 e2e 测试里。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import type { ESLint } from "eslint";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createSyntaxOnlyRepoEslint } from "../fixtures/eslint-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const UNKNOWN_CLASS_RULE = "no-unknown-classes";

const PackageScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()) });

interface CommandOutcome {
  readonly code: number;
  readonly output: string;
}

function runCommand(cwd: string, command: string, extraArgs: readonly string[] = []): Promise<CommandOutcome> {
  const [bin = "", ...args] = command.trim().split(/\s+/u);
  const env = { ...process.env, PATH: `${join(cwd, "node_modules", ".bin")}${delimiter}${process.env["PATH"] ?? ""}` };
  return new Promise((resolveOutcome) => {
    execFile(
      bin === "node" ? process.execPath : bin,
      [...args, ...extraArgs],
      { cwd, env, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolveOutcome({ code, output: `${stdout}\n${stderr}` });
      },
    );
  });
}

async function readScripts(): Promise<Readonly<Record<string, string>>> {
  const raw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  return parseJson(raw, PackageScriptsSchema).scripts;
}

function scriptOf(scripts: Readonly<Record<string, string>>, name: string): string {
  const command = scripts[name];
  if (command === undefined) throw new Error(`package.json 缺少脚本 ${name}`);
  return command;
}

describe("#657 标准 1：no-unknown-classes 对整个看板开启", () => {
  const UNKNOWN_CLASS_PATHS = [
    "apps/board/src/new-feature/Widget.tsx",
    "apps/board/src/terminals/input/C4Sample.tsx",
    "apps/board/src/terminals/viewport/C4Sample.tsx",
    "apps/board/src/C4RootSample.tsx",
  ] as const;
  const VALID_CLASSES = "flex items-center gap-1.5 p-2 bg-bg-page text-accent text-caption font-mono leading-compact rounded-md";
  const eslint: ESLint = createSyntaxOnlyRepoEslint();

  async function lintClassName(relPath: string, className: string): Promise<{ readonly fatal: boolean; readonly unknownErrors: number }> {
    const code = `export function C4Sample(): unknown {\n  return <div className="${className}" />;\n}\n`;
    const results = await eslint.lintText(code, { filePath: resolve(REPO_ROOT, relPath) });
    const messages = results.flatMap((res) => res.messages);
    return {
      fatal: messages.some((msg) => msg.ruleId === null),
      unknownErrors: messages.filter((msg) => msg.severity === 2 && (msg.ruleId ?? "").includes(UNKNOWN_CLASS_RULE)).length,
    };
  }

  beforeAll(async () => {
    await lintClassName("apps/board/src/new-feature/Warm.tsx", "flex");
  });

  it.each(UNKNOWN_CLASS_PATHS)("#657 标准 1：%s 写未知类 not-a-real-tw-class 时报 no-unknown-classes 错误", async (relPath) => {
    const outcome = await lintClassName(relPath, "flex not-a-real-tw-class");
    expect(outcome.fatal).toBe(false);
    expect(outcome.unknownErrors).toBeGreaterThan(0);
  });

  it.each(UNKNOWN_CLASS_PATHS)("#657 标准 1：%s 写合法 Tailwind 类与自定义记号类时不报 no-unknown-classes", async (relPath) => {
    const outcome = await lintClassName(relPath, VALID_CLASSES);
    expect(outcome.fatal).toBe(false);
    expect(outcome.unknownErrors).toBe(0);
  });
});

describe("#657 标准 2：check:style-tokens 报错文案改用新记号名", () => {
  const CSS_REL = "apps/board/src/conversation/messages/c4-legacy.css";
  const TSX_REL = "apps/board/src/conversation/messages/C4Legacy.tsx";
  const FILES: Readonly<Record<string, string>> = {
    "apps/board/src/shared/tokens.css": "@theme static {\n  --spacing: 4px;\n}\n",
    [CSS_REL]: ".c4-legacy {\n  font-size: 14px;\n  padding: 12px;\n  --c4-legacy-size: 2px;\n}\n",
    [TSX_REL]: "export function C4Legacy(): unknown {\n  return <p style={{ fontSize: 13, marginTop: 8 }} />;\n}\n",
  };
  let fixtureRoot: string | undefined;

  afterAll(async () => {
    if (fixtureRoot !== undefined) await rm(fixtureRoot, { recursive: true, force: true });
  });

  it("#657 标准 2：临时目录里有硬编码字号、间距、自定义属性与内联数值样式时报错，且只提示新记号名", async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), "orca-acceptance-657-tokens-"));
    for (const [relPath, content] of Object.entries(FILES)) {
      await mkdir(dirname(join(fixtureRoot, relPath)), { recursive: true });
      await writeFile(join(fixtureRoot, relPath), content, "utf8");
    }
    const outcome = await runCommand(REPO_ROOT, scriptOf(await readScripts(), "check:style-tokens"), ["--root", fixtureRoot]);
    expect(outcome.code).not.toBe(0);
    expect(outcome.output).toContain(CSS_REL);
    expect(outcome.output).toContain(TSX_REL);
    expect(outcome.output).not.toMatch(/--font-size-/u);
    expect(outcome.output).not.toMatch(/--space-(?!safe-)/u);
    expect(outcome.output).toMatch(/--text-/u);
    expect(outcome.output).toMatch(/--spacing|--space-safe-/u);
  });

  it("#657 标准 2：仓库根目录下 check:style-tokens 通过", async () => {
    const outcome = await runCommand(REPO_ROOT, scriptOf(await readScripts(), "check:style-tokens"));
    expect(outcome.output).not.toMatch(/未通过/u);
    expect(outcome.code).toBe(0);
  });
});

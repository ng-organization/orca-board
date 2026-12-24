import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  type LoadOrchestrationConfigOptions,
  type LoadedOrchestrationConfig,
  type OrchestrationConfigIssue,
} from "./orchestration-config.ts";

const LOCAL = "override.toml";
const bundled = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");

const load = (lines: readonly string[]): Promise<LoadedOrchestrationConfig> =>
  loadOrchestrationConfig({ localOverrideToml: `${lines.join("\n")}\n`, localOverridePath: LOCAL });

async function firstIssue(options: LoadOrchestrationConfigOptions): Promise<OrchestrationConfigIssue> {
  try {
    await loadOrchestrationConfig(options);
  } catch (err: unknown) {
    const issue = err instanceof OrchestrationConfigError ? err.issues[0] : undefined;
    if (issue === undefined) throw err;
    return issue;
  }
  throw new Error("Expected OrchestrationConfigError but config loaded successfully");
}

const issueOf = (lines: readonly string[]): Promise<OrchestrationConfigIssue> =>
  firstIssue({ localOverrideToml: `${lines.join("\n")}\n`, localOverridePath: LOCAL });

describe("一张单最多占多少文件：limits.claim_max_files（标准 3）", () => {
  it("自带的默认表写着 60，读出来就是 60", async () => {
    expect(bundled).toMatch(/^claim_max_files = 60$/mu);
    expect((await loadOrchestrationConfig()).limits).toMatchObject({ claimMaxFiles: 60 });
  });

  it("默认表里没配这一项：读配置时就报错", async () => {
    const without = bundled.replace(/^claim_max_files = .*\n/mu, "");
    expect(without).not.toBe(bundled);
    expect(await firstIssue({ defaultsToml: without })).toMatchObject({ source: "orchestration-tables.toml", path: "limits.claim_max_files" });
  });

  it.each([1, 200])("本机改成 %d 就读出 %d，版本号跟着变", async (value) => {
    const changed = await load(["[limits]", `claim_max_files = ${String(value)}`]);
    expect(changed.limits).toMatchObject({ claimMaxFiles: value });
    expect(changed.version).not.toBe((await loadOrchestrationConfig()).version);
  });

  it.each(["0", "-1", "1.5", '"60"'])("写成 %s：报错指到本机那一行", async (value) => {
    expect(await issueOf(["[limits]", `claim_max_files = ${value}`])).toMatchObject({ source: LOCAL, line: 2, path: "limits.claim_max_files" });
  });
});

const HEAD = '[projects."example/repo"]';
const OPENAPI = '{ path = "docs/reference/openapi.json", command = "pnpm run generate:openapi" }';

const generated = (...entries: readonly string[]): readonly string[] => [HEAD, "generated_files = [", ...entries.map((entry) => `  ${entry},`), "]"];

const entryFor = (path: string): string => `{ path = ${JSON.stringify(path)}, command = "make gen" }`;

/** 第一条是好的，第二条是被测的那条；报错要指到第二条，行号落在 generated_files 这一块里。 */
async function loadSecondEntry(entry: string): Promise<{ readonly issue: OrchestrationConfigIssue; readonly lineCount: number }> {
  const lines = generated(OPENAPI, entry);
  return { issue: await issueOf(lines), lineCount: lines.length };
}

const secondEntryPath = (field: string): RegExp => new RegExp(`^projects\\.("?)example/repo\\1\\.generated_files\\.1${field}$`, "u");

describe("程序生成的文件：projects.<项目>.generated_files（标准 8）", () => {
  it("读出路径和重新生成的命令，路径统一过写法；主干上有没有不在这儿查", async () => {
    const config = await load(generated(
      OPENAPI,
      '{ path = "./packages//没有这个 目录/", command = "make gen" }',
      entryFor("app/[id].gen.ts"),
    ));
    expect(config.projectOverrides).toEqual([{
      id: "example/repo",
      generatedFiles: [
        { path: "docs/reference/openapi.json", command: "pnpm run generate:openapi" },
        { path: "packages/没有这个 目录", command: "make gen" },
        { path: "app/[id].gen.ts", command: "make gen" },
      ],
    }]);
  });

  it("各项目各写各的；没写这一项的项目读出来跟原来一样", async () => {
    const config = await load([
      ...generated(OPENAPI),
      '[projects."other/repo"]', `generated_files = [${entryFor("dist")}]`,
      '[projects."plain/repo"]', 'merge_method = "squash"',
    ]);
    expect(config.projectOverrides).toEqual([
      { id: "example/repo", generatedFiles: [{ path: "docs/reference/openapi.json", command: "pnpm run generate:openapi" }] },
      { id: "other/repo", generatedFiles: [{ path: "dist", command: "make gen" }] },
      { id: "plain/repo", mergeMethod: "squash" },
    ]);
  });

  it.each(["", ".", "./", "/srv/out.json", "../out.json", "docs/../out.json", "docs/*.json", "docs/v?.json", "docs/{a,b}.json"])(
    "路径写法不对，读设置时就报错：%j",
    async (path) => {
      const { issue, lineCount } = await loadSecondEntry(entryFor(path));
      expect(issue.source).toBe(LOCAL);
      expect(issue.path).toMatch(secondEntryPath("\\.path"));
      expect(issue.line).toBeGreaterThanOrEqual(2);
      expect(issue.line).toBeLessThanOrEqual(lineCount);
    },
  );

  it.each([
    { name: "没写重新生成的命令", entry: '{ path = "dist" }', field: "\\.command" },
    { name: "命令是空的", entry: '{ path = "dist", command = "" }', field: "\\.command" },
    { name: "命令只有空格", entry: '{ path = "dist", command = "   " }', field: "\\.command" },
    { name: "命令写成数组", entry: '{ path = "dist", command = ["make", "gen"] }', field: "\\.command" },
    { name: "没写路径", entry: '{ command = "make gen" }', field: "\\.path" },
    { name: "多写了不认识的键", entry: '{ path = "dist", command = "make gen", cmd = "x" }', field: "\\.cmd" },
    { name: "只写了一个路径字符串", entry: '"dist"', field: "" },
  ])("$name：读设置时就报错", async ({ entry, field }) => {
    const { issue, lineCount } = await loadSecondEntry(entry);
    expect(issue.source).toBe(LOCAL);
    expect(issue.path).toMatch(secondEntryPath(field));
    expect(issue.line).toBeGreaterThanOrEqual(2);
    expect(issue.line).toBeLessThanOrEqual(lineCount);
  });
});

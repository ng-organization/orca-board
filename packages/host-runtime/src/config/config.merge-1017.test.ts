import { describe, expect, it } from "vitest";
import { OrchestrationConfigError, loadOrchestrationConfig } from "../index.ts";

// #1017 验收测试（编排表 [merge] 段与 [projects."owner/repo"] 合入方式覆写 · 加载部分）。
// 小单写明了字段名与默认值，没写死的地方这样定：
// - loadOrchestrationConfig() 的返回值上新增 merge（camelCase 四个字段）；预写时还没有，按名字现取。
// - 本机覆写用 localOverrideToml 传入，不给 localOverridePath 时报错来源记为 "orchestration.toml"。
// - 报错 path 沿用现有写法：TOML 路径用点连接、字段用 snake_case（如 merge.poll_interval_seconds）；
//   项目键含斜杠，接受 projects.example/repo.merge_method 或 projects."example/repo".merge_method。

const DEFAULT_MERGE = {
  defaultWaitMinutes: 120,
  pollIntervalSeconds: 60,
  githubRetryAttempts: 5,
  githubRetryBackoffSeconds: 10,
} as const;

interface IssueLocation {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
}

async function loadedMerge(localOverrideToml?: string): Promise<unknown> {
  const loaded = await loadOrchestrationConfig(localOverrideToml === undefined ? undefined : { localOverrideToml });
  const merge: unknown = Reflect.get(loaded, "merge");
  return merge;
}

async function firstIssue(localOverrideToml: string): Promise<IssueLocation> {
  try {
    await loadOrchestrationConfig({ localOverrideToml });
  } catch (error: unknown) {
    if (!(error instanceof OrchestrationConfigError)) throw error;
    const first = error.issues[0];
    if (first === undefined) throw new Error("OrchestrationConfigError 没有 issues", { cause: error });
    return { source: first.source, line: first.line, path: first.path };
  }
  throw new Error("预期抛 OrchestrationConfigError，实际加载成功");
}

// 第 5 行放一个合法字段（避开被测字段，免得重复键变成 TOML 语法错误），第 6 行放被测字段。
function mergeOverride(key: string, fieldLine: string): string {
  const validFiller = key === "default_wait_minutes" ? "poll_interval_seconds = 30" : "default_wait_minutes = 90";
  return [
    "# local orchestration override",
    "# only the fields that differ from the bundled defaults",
    "",
    "[merge]",
    validFiller,
    fieldLine,
    "",
  ].join("\n");
}

describe("验收 1：[merge] 默认值与局部覆写", () => {
  it("验收1-无本机覆写时 merge 返回四个默认值", async () => {
    expect(await loadedMerge()).toEqual(DEFAULT_MERGE);
  });

  it("验收1-本机只覆写 poll_interval_seconds = 15 时其余三个字段保持默认", async () => {
    const merge = await loadedMerge(["[merge]", "poll_interval_seconds = 15", ""].join("\n"));
    expect(merge).toEqual({ ...DEFAULT_MERGE, pollIntervalSeconds: 15 });
  });
});

describe("验收 2：配置非法值报来源、行号与字段路径", () => {
  it.each([
    { label: "0", field: "poll_interval_seconds = 0", key: "poll_interval_seconds" },
    { label: "负数", field: "github_retry_attempts = -1", key: "github_retry_attempts" },
    { label: "非整数", field: "github_retry_backoff_seconds = 1.5", key: "github_retry_backoff_seconds" },
    { label: "超范围（超过 1440）", field: "default_wait_minutes = 1441", key: "default_wait_minutes" },
    { label: "超范围（超过 600）", field: "poll_interval_seconds = 601", key: "poll_interval_seconds" },
    { label: "超范围（超过 20）", field: "github_retry_attempts = 21", key: "github_retry_attempts" },
    { label: "超范围（超过 120）", field: "github_retry_backoff_seconds = 121", key: "github_retry_backoff_seconds" },
    { label: "未知键", field: "poll_interval_secs = 15", key: "poll_interval_secs" },
  ])("验收2-[merge] 写入 $label 时抛 OrchestrationConfigError，issues[0] 指向第 6 行的 merge.$key", async ({ field, key }) => {
    const issue = await firstIssue(mergeOverride(key, field));
    expect(issue).toEqual({ source: "orchestration.toml", line: 6, path: `merge.${key}` });
  });

  it("验收2-[projects.\"example/repo\"] 写入非法 merge_method 时 issues[0] 指向该项目那一行", async () => {
    const toml = [
      "# local orchestration override",
      "[projects.\"other/repo\"]",
      "merge_method = \"rebase\"",
      "",
      "[projects.\"example/repo\"]",
      "merge_method = \"fast-forward\"",
      "",
    ].join("\n");
    const issue = await firstIssue(toml);
    expect({ source: issue.source, line: issue.line }).toEqual({ source: "orchestration.toml", line: 6 });
    expect(["projects.example/repo.merge_method", "projects.\"example/repo\".merge_method"]).toContain(issue.path);
  });
});

// #1546：项目设置里的 generated_files（程序生成、几张单可以同时改的文件）。
const loadProjects = (lines: readonly string[]): ReturnType<typeof loadOrchestrationConfig> =>
  loadOrchestrationConfig({ localOverrideToml: `${lines.join("\n")}\n` });

const HEAD = '[projects."example/repo"]';
const OPENAPI = '{ path = "docs/reference/openapi.json", command = "pnpm run generate:openapi" }';

const generated = (...entries: readonly string[]): readonly string[] => [HEAD, "generated_files = [", ...entries.map((entry) => `  ${entry},`), "]"];

const entryFor = (path: string): string => `{ path = ${JSON.stringify(path)}, command = "make gen" }`;

/** 第一条是好的，第二条是被测的那条；报错要指到第二条，行号落在 generated_files 这一块里。 */
async function loadSecondEntry(entry: string): Promise<{ readonly issue: IssueLocation; readonly lineCount: number }> {
  const lines = generated(OPENAPI, entry);
  return { issue: await firstIssue(`${lines.join("\n")}\n`), lineCount: lines.length };
}

const secondEntryPath = (field: string): RegExp => new RegExp(`^projects\\.("?)example/repo\\1\\.generated_files\\.1${field}$`, "u");

describe("程序生成的文件：projects.<项目>.generated_files（标准 8）", () => {
  it("读出路径和重新生成的命令，路径统一过写法；主干上有没有不在这儿查", async () => {
    const config = await loadProjects(generated(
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
    const config = await loadProjects([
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
      expect(issue.source).toBe("orchestration.toml");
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
    expect(issue.source).toBe("orchestration.toml");
    expect(issue.path).toMatch(secondEntryPath(field));
    expect(issue.line).toBeGreaterThanOrEqual(2);
    expect(issue.line).toBeLessThanOrEqual(lineCount);
  });
});

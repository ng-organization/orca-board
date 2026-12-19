// #342 验收预写：第 1、2、6、7 条里查仓库内容的部分。#342 = 308-2 删中枢、快车道、合入门和中枢边界检查。
// 本文件不是「测中枢边界检查的测试」，做完后要留着；第 6 条里 check:deps 照样挡住 host-runtime 的那部分见
// host-runtime-deps.acceptance.integration.test.ts。
//
// 第 1 条搜索的认法（工人照这个放文件）：
//   - 搜索范围：git 跟踪的 apps/、packages/、tools/、.github/ 下的文件，加上仓库根目录下的文件（*.md 和 LICENSE 是文档，不算配置）。
//     文件内容和文件路径都搜，按原样大小写匹配。
//   - 例外一：冻结的旧迁移文件、本单新加的迁移和它的升级测试——认法是「放在 apps/server/src/ 下、文件名含 migration」，
//     例如 adapters/sqlite/sqlite-legacy-migrations.ts、adapters/sqlite/sqlite-hub-removal-migration.ts、
//     adapters/sqlite/sqlite-hub-removal-migration.upgrade.test.ts。
//   - 例外二：这条搜索测试本身（就是本文件）。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { GLOSSARY_TERMS, parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { OPENAPI_RELATIVE_PATH, renderOpenApiJson } from "../../quality/check-openapi.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const THIS_FILE = posix.join("tools/testing/boundary-rules", basename(import.meta.filename));

function git(args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function trackedFiles(pathspecs: readonly string[]): string[] {
  return git(["ls-files", "-z", "--", ...pathspecs])
    .split("\0")
    .filter((file) => file.length > 0 && existsSync(join(REPO_ROOT, file)));
}

function exists(relPath: string): boolean {
  return existsSync(join(REPO_ROOT, relPath));
}

// ---- 第 1 条：「做什么」列的目录和文件不存在 ----

// 不带条件的：目录和文件。
const REMOVED_PATHS = [
  "apps/server/src/service/hub",
  "apps/server/src/role-runtime-assembly.ts",
  "apps/server/src/api/owner-role-spawn-route.ts",
  "apps/server/src/service/owner-role-spawn-service.ts",
  "apps/server/src/service/front-gate/merge-gate",
  "apps/server/src/adapters/front-gate/front-gate-merge-port.ts",
  "packages/contract/src/hub",
  // packages/contract/src/work-groups 已按 ADR 0026（#746 / #791）重建为非中枢工作组契约目录，因此移出禁令清单（#820）。
  "packages/contract/src/roles",
  "tools/hub-boundary",
  "tools/eslint-rules/hub",
  ".github/workflows/hub-simulation-nightly.yml",
];
// 不带条件的：按名字认的一批文件（目录, 文件名开头）。
const REMOVED_NAME_PREFIXES = [
  { dir: "apps/server/src/adapters/front-gate", prefix: "front-gate-merge-port", what: "合入门适配和它的测试" },
  { dir: "tools/workflows", prefix: "hub-sim-", what: "tools/workflows/hub-sim-*" },
  { dir: "tools/testing/boundary-rules", prefix: "check-hub-boundary.", what: "测中枢边界检查的测试" },
];

// 带条件的（「以删完后还有没有别人用为准」）：apps/server/src/adapters/ 下只给中枢和角色运行时用的适配。
// 认法：还在的正式代码文件，必须能从这批以外的正式代码顺着相对引用走到；走不到就是没人用了、应删掉。
// 正式代码 = apps/、packages/ 下的 .ts/.tsx，去掉测试（*.test.*）、测试辅助（*-helper.*、*-test-fixture.*）和 testing/ 目录。
const CONDITIONAL_ADAPTER_PATTERNS = [
  /^apps\/server\/src\/adapters\/sqlite-hub-[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/sqlite\/sqlite-hub-[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/sqlite-role-runtime[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/sqlite\/sqlite-role-slot-[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/sqlite\/sqlite-task-accounting[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/(?:sqlite\/)?task-accounting-transcript\.ts$/u,
  /^apps\/server\/src\/adapters\/account-pool-quota[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/provider-capabilities[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/role-transcript-inspector[^/]*\.ts$/u,
  /^apps\/server\/src\/adapters\/role-handoff-summary\.ts$/u,
  /^apps\/server\/src\/adapters\/role-stop-failure-hook\.ts$/u,
];

function isProductionCode(file: string): boolean {
  return (
    /\.tsx?$/u.test(file) &&
    !/\.test\.tsx?$/u.test(file) &&
    !/(?:\.(?:integration|e2e)-helper|-test-fixture)\.tsx?$/u.test(file) &&
    !/(?:^|\/)testing\//u.test(file)
  );
}

function relativeImports(file: string, codeFiles: ReadonlySet<string>): string[] {
  const text = readFileSync(join(REPO_ROOT, file), "utf8");
  const specs = [
    ...text.matchAll(/\bfrom\s*["'](\.{1,2}\/[^"']+)["']/gu),
    ...text.matchAll(/\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/gu),
    ...text.matchAll(/\bimport\s+["'](\.{1,2}\/[^"']+)["']/gu),
  ].map((match) => match[1] ?? "");
  return specs.flatMap((spec) => {
    const base = posix.normalize(posix.join(posix.dirname(file), spec));
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base.replace(/\.js$/u, ".ts")];
    const hit = candidates.find((candidate) => codeFiles.has(candidate));
    return hit === undefined ? [] : [hit];
  });
}

function unusedConditionalAdapters(): string[] {
  const code = trackedFiles(["apps", "packages"]).filter(isProductionCode);
  const codeSet = new Set(code);
  const isConditional = (file: string): boolean => CONDITIONAL_ADAPTER_PATTERNS.some((re) => re.test(file));
  const reached = new Set<string>();
  const queue = code.filter((file) => !isConditional(file));
  for (const file of queue) reached.add(file);
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined) break;
    for (const target of relativeImports(file, codeSet)) {
      if (!reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  return code.filter((file) => isConditional(file) && !reached.has(file));
}

describe("criterion 1: what the issue lists as removed is gone", () => {
  it("criterion 1: the listed directories and files do not exist", () => {
    expect(REMOVED_PATHS.filter(exists)).toEqual([]);
  });

  it.each(REMOVED_NAME_PREFIXES)("criterion 1: no $what left in $dir", ({ dir, prefix }) => {
    const left = trackedFiles([dir]).filter((file) => posix.dirname(file) === dir && basename(file).startsWith(prefix));
    expect(left).toEqual([]);
  });

  it("criterion 1: the hub / role-runtime-only adapters that remain are still used by other production code", () => {
    expect(unusedConditionalAdapters(), "这些适配已经没有别的正式代码用了，应删掉").toEqual([]);
  });
});

// ---- 第 1 条：搜索 ----

const SEARCH_TERMS = [
  "createHubService",
  "HubService",
  "hub-boundary",
  "HUB_BOUNDARY",
  "check:hub-boundary",
  "inspectMergeGate",
  "createFrontGateMergePort",
  "FrontGateMergePort",
  "fastTrack",
  "fast_track",
  "fastLane",
  "fast-lane",
  "fast_lane",
];

function searchScope(): string[] {
  const rootFiles = trackedFiles(["."]).filter((file) => !file.includes("/") && !/\.md$/u.test(file) && file !== "LICENSE");
  return ["apps", "packages", "tools", ".github", ...rootFiles];
}

function isSearchException(file: string): boolean {
  if (file === THIS_FILE) return true;
  return file.startsWith("apps/server/src/") && basename(file).includes("migration");
}

// git grep 搜不到时退出码是 1，按「没有命中」算；别的失败照常抛出。
function gitGrep(args: readonly string[]): string {
  try {
    return git(args);
  } catch (err: unknown) {
    const status = typeof err === "object" && err !== null && "status" in err ? err.status : null;
    if (status === 1) return "";
    throw err;
  }
}

function contentHits(): string[] {
  const args = ["grep", "-n", "-I", "--no-color", "-F", ...SEARCH_TERMS.flatMap((term) => ["-e", term]), "--", ...searchScope()];
  return gitGrep(args)
    .split("\n")
    .filter((line) => line.length > 0)
    .filter((line) => !isSearchException(line.slice(0, line.indexOf(":"))))
    .map((line) => (line.length > 240 ? `${line.slice(0, 240)}…` : line));
}

function pathHits(): string[] {
  return trackedFiles(searchScope()).filter(
    (file) => !isSearchException(file) && SEARCH_TERMS.some((term) => file.includes(term)),
  );
}

describe("criterion 1: search finds none of the removed names outside the allowed exceptions", () => {
  it("criterion 1: no file content in apps/, packages/, tools/, .github/ or root config files mentions them", () => {
    expect(contentHits()).toEqual([]);
  });

  it("criterion 1: no file path in apps/, packages/, tools/, .github/ or root config files contains them", () => {
    expect(pathHits()).toEqual([]);
  });
});

// ---- 第 2 条：openapi.json 是重新生成的 ----

it("criterion 2: docs/reference/openapi.json is exactly what the current contract generates", async () => {
  const actual = readFileSync(join(REPO_ROOT, OPENAPI_RELATIVE_PATH), "utf8");
  expect(actual === (await renderOpenApiJson()), "openapi.json 跟现在的接口约定生成结果不一致，应重新生成").toBe(true);
});

// ---- 第 6 条：检查链、CI、夜间模拟工作流 ----

const PackageJsonSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const WorkflowSchema = z.object({
  jobs: z.record(
    z.string(),
    z.object({ steps: z.array(z.object({ name: z.string().optional(), run: z.string().optional(), uses: z.string().optional() })).optional() }),
  ),
});
const MENTIONS_HUB_BOUNDARY_RE = /hub[-_ ]?boundary|hub capability boundary/iu;

describe("criterion 6: checks no longer run the hub boundary check", () => {
  it("criterion 6: `pnpm run check` no longer runs the hub boundary check (no check:hub-boundary script, not in the chain)", () => {
    const pkg = parseJson(readFileSync(join(REPO_ROOT, "package.json"), "utf8"), PackageJsonSchema);
    expect(Object.keys(pkg.scripts).filter((name) => MENTIONS_HUB_BOUNDARY_RE.test(name))).toEqual([]);
    const chain = (pkg.scripts["check"] ?? "").split("&&").map((step) => step.trim());
    expect(chain.length).toBeGreaterThan(1);
    expect(chain.filter((step) => MENTIONS_HUB_BOUNDARY_RE.test(step))).toEqual([]);
    const chainedScripts = chain.flatMap((step) => {
      const match = /^pnpm run (\S+)$/u.exec(step);
      return match?.[1] === undefined ? [] : [pkg.scripts[match[1]] ?? ""];
    });
    expect(chainedScripts.filter((command) => MENTIONS_HUB_BOUNDARY_RE.test(command))).toEqual([]);
  });

  it("criterion 6: .github/workflows/ci.yml has no hub boundary step", () => {
    const workflow = WorkflowSchema.parse(parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((step) => MENTIONS_HUB_BOUNDARY_RE.test(`${step.name ?? ""}\n${step.run ?? ""}`))).toEqual([]);
  });

  it("criterion 6: the hub nightly simulation workflow is gone", () => {
    const workflows = trackedFiles([".github/workflows"]);
    expect(workflows).toContain(".github/workflows/ci.yml");
    expect(workflows.filter((file) => /hub[-_]?sim/iu.test(basename(file)))).toEqual([]);
    expect(exists(".github/workflows/hub-simulation-nightly.yml")).toBe(false);
  });
});

// ---- 第 7 条：词汇 ----

const REMOVED_GLOSSARY_ENTRIES = ["规划", "审计", "快车道"];
const REMOVED_GLOSSARY_KEYS = ["planner", "auditor", "fastTrack"];

describe("criterion 7: vocabulary", () => {
  it("criterion 7: GLOSSARY.md has no 规划 / 审计 / 快车道 entries", () => {
    const raw = readFileSync(join(REPO_ROOT, "GLOSSARY.md"), "utf8");
    // 词条认法跟 packages/contract/src/testing/glossary.test.ts 一样：行首 **词**：
    const entries = [...raw.matchAll(/^\*\*([^*\r\n]+)\*\*[：:]/gmu)].map((match) => (match[1] ?? "").trim());
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((entry) => REMOVED_GLOSSARY_ENTRIES.includes(entry))).toEqual([]);
  });

  it("criterion 7: GLOSSARY_TERMS has no planner / auditor / fastTrack keys", () => {
    expect(Object.keys(GLOSSARY_TERMS).filter((key) => REMOVED_GLOSSARY_KEYS.includes(key))).toEqual([]);
  });
});


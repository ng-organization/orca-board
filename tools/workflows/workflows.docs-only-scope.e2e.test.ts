// #1256 第 3 件：只改文档的 PR 和合并队列，测试任务只跑会读真实文档的那组；认不出是不是纯文档，按不是算，跑全套。
// 前半读真仓库的 .github/workflows/ci.yml 按行为核，后半在临时 git 仓库里真跑判范围的脚本。约定：
//   - 判范围：node tools/testing/runner-isolation/decide-test-scope.ts --base <提交> --head <提交>，在当前工作目录的 git 仓库里比，
//     往 $GITHUB_OUTPUT 追加一行 scope=docs 或 scope=full，退出码 0。只用 Node 自带模块和仓库里的相对引用，不装依赖就能跑。
//     算得清楚、有改动、而且全是真实文档才写 docs；参数缺了或为空写 full，同时把原因打到 stderr。
//   - test-unit、test-integration、test-e2e 里都有 id: scope 的一步跑它，放在装依赖之前。
//     PR 比 pr-guard 给的 merge_base_sha 到 head_sha，合并队列比 merge_group.base_sha 到 head_sha。
//     后面的步骤只有在 steps.scope.outputs.scope 恰好是 docs 时才走轻量，空的、别的值都跑全套。
//   - 轻量时用 node tools/testing/runner-isolation/doc-reading-tests.ts --project <unit|integration|e2e> 列出要跑的测试文件
//     （一行一个），只把这些文件交给 vitest；它退出码非 0 或一行都没有，任务必须红。
//     e2e 六片各自带 --shard=i/6 跑这组；unit / integration 只在第 1 片跑这组（不带 --shard），其余片判完以后没有别的步骤。
//   - 列文件和跑测试写在同一步里，或经 $RUNNER_TEMP 下的文件传；本机也要跑得动这段 bash（macOS 自带的是 3.2，没有 mapfile）。
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { REPO_ROOT, SHA, loadCi, type ScenarioName } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { simulateWorkflow, type JobRun } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { callsOf, flagValue, hasToken, label, looseningFlags, vitestRunsOf } from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import { DOC_TESTS_ONLY_JOBS } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";
import { runRealGit, spawnCommand } from "../testing/fixtures/guard-runner.ts";

const DECIDE_SCRIPT = "tools/testing/runner-isolation/decide-test-scope.ts";
const LIST_SCRIPT = "tools/testing/runner-isolation/doc-reading-tests.ts";
const DOC_TESTS: Readonly<Record<string, readonly string[]>> = {
  unit: ["packages/sample/src/reads-docs.test.ts", "tools/sample/reads-docs.test.ts"],
  integration: ["tools/sample/reads-docs.integration.test.ts"],
  e2e: ["apps/sample/src/reads-docs.e2e.test.ts", "tools/sample/reads-docs.e2e.test.ts"],
};
const COMPARED: Readonly<Partial<Record<ScenarioName, readonly [string, string]>>> = {
  "pr-normal": [SHA.prMergeBase, SHA.prHead],
  "pr-check-adjustment": [SHA.prMergeBase, SHA.prHead],
  "merge-group": [SHA.mergeGroupBase, SHA.head],
};
const DOCS_SCENARIOS = ["pr-normal", "pr-check-adjustment", "merge-group"] as const;

const ci = loadCi();
const E2E_SHARD_COUNT = z
  .object({ shard: z.array(z.number().int().positive()).min(1) })
  .parse(ci.jobs["test-e2e"]?.strategy?.matrix).shard.length;
const fullRuns = new Map<ScenarioName, readonly JobRun[]>();
const projectOf = (run: JobRun): string | undefined => DOC_TESTS_ONLY_JOBS[run.jobId];
const listReply = (project: string, stdout: string, exitCode: number) => ({ when: `${LIST_SCRIPT} --project ${project}`, stdout, exitCode });
const LISTED = Object.entries(DOC_TESTS).map(([project, files]) => listReply(project, `${files.join("\n")}\n`, 0));

/** 判范围没有输出时的整遍模拟（跑全套），几条测试共用一份。 */
function fullRun(scenario: ScenarioName): readonly JobRun[] {
  const hit = fullRuns.get(scenario) ?? simulateWorkflow(ci, scenario, { replies: LISTED });
  fullRuns.set(scenario, hit);
  return hit;
}

function isRed(run: JobRun): boolean {
  return run.active && !run.continueOnError && run.steps.some((s) => s.active && !s.continueOnError && s.exitCode !== 0);
}

/** 交给 vitest 的测试文件（去掉选项和 --project 的值）。 */
function filesOf(args: readonly string[]): readonly string[] {
  return args.filter((arg, i) => !arg.startsWith("-") && args[i - 1] !== "--project");
}

/** 判范围这一步：在、会跑、在装依赖之前、比的两个提交对。 */
function scopeStepProblems(run: JobRun, scenario: ScenarioName): readonly string[] {
  const step = run.steps.find((s) => s.id === "scope");
  if (step?.active !== true) return ["没有会跑的 id: scope 步骤"];
  const firstPnpm = run.steps.find((s) => s.calls.some((call) => call[0] === "pnpm"));
  const compared = step.calls.filter((call) => hasToken(call, DECIDE_SCRIPT)).map((call) => [flagValue(call, "--base"), flagValue(call, "--head")]);
  const problems = JSON.stringify(compared) === JSON.stringify([COMPARED[scenario]]) ? [] : [`判范围比的提交是 ${JSON.stringify(compared)}`];
  return firstPnpm !== undefined && firstPnpm.index < step.index ? [...problems, "判范围放在了装依赖之后"] : problems;
}

/** 轻量时真正跑测试的那个任务：先装依赖，再只跑列出来的那些文件，不带放松或分片参数。 */
function docTestProblems(run: JobRun, project: string, expectedShard: string | null): readonly string[] {
  const calls = callsOf(run, true);
  const vitestCalls = calls.flatMap((c, at) => vitestRunsOf(c).map((args) => ({ at, args })));
  const install = calls.findIndex(({ call }) => call[0] === "pnpm" && call[1] === "install" && call.includes("--frozen-lockfile"));
  const banned = vitestCalls.flatMap(({ args }) => [
    ...looseningFlags(args),
    ...args.filter((a) => (expectedShard === null ? /^--(?:shard|passWithNoTests)?(?:=|$)/u : /^--passWithNoTests(?:=|$)/u).test(a)),
  ]);
  const shards = vitestCalls.map(({ args }) => flagValue(args, "--shard"));
  const bash4Only = run.steps.filter((s) => s.active && /\b(?:mapfile|readarray)\b/u.test(s.runText)).map((s) => s.name);
  const facts = {
    failed: run.steps.filter((s) => s.active && s.exitCode !== 0).map((s) => `${s.name}：${s.stderr.slice(-200)}`),
    files: vitestCalls.flatMap(({ args }) => filesOf(args)).sort(),
    projects: [...new Set(vitestCalls.map(({ args }) => flagValue(args, "--project")))],
    shards,
    banned,
    bash4Only,
    installedFirst: install >= 0 && vitestCalls.every(({ at }) => at > install),
    ranWithoutFiles: vitestCalls.some(({ args }) => filesOf(args).length === 0),
  };
  const wanted = {
    failed: [],
    files: DOC_TESTS[project],
    projects: [project],
    shards: [expectedShard],
    banned: [],
    bash4Only: [],
    installedFirst: true,
    ranWithoutFiles: false,
  };
  return JSON.stringify(facts) === JSON.stringify(wanted) ? [] : [`跑的是 ${JSON.stringify(facts)}，应为 ${JSON.stringify(wanted)}`];
}

function lightJobProblems(scenario: ScenarioName, run: JobRun): readonly string[] {
  const project = projectOf(run);
  if (project === undefined) return [];
  const scopeAt = run.steps.findIndex((s) => s.id === "scope");
  const after = run.steps.filter((s) => s.active && s.index > scopeAt).map((s) => s.name);
  const body = project === "e2e"
    ? docTestProblems(run, project, `${String(run.comboIndex + 1)}/${String(E2E_SHARD_COUNT)}`)
    : run.comboIndex === 0 ? docTestProblems(run, project, null) : after.map((name) => `判完以后还跑了「${name}」`);
  return [...scopeStepProblems(run, scenario), ...body].map((p) => `${scenario}：${label(run)} ${p}`);
}

describe("#1256 第 3 件：纯文档走轻量检查", () => {
  it("表「纯文档」各行：unit / integration 第 1 片和 e2e 各片只跑读文档的测试，unit / integration 其余片判完就结束；别的任务和跑全套时一步不差", () => {
    const problems: string[] = [];
    for (const scenario of DOCS_SCENARIOS) {
      const light = simulateWorkflow(ci, scenario, { scopeOutput: "docs", replies: LISTED });
      problems.push(...light.flatMap((run) => lightJobProblems(scenario, run)));
      const untouched = (runs: readonly JobRun[]): readonly JobRun[] => runs.filter((run) => projectOf(run) === undefined);
      expect(untouched(light)).toEqual(untouched(fullRun(scenario)));
    }
    expect(problems).toEqual([]);
  });

  it("读文档的测试列不出来（退出码非 0、一行都没有、只有空行）或跑不过时，三个测试任务都必须红，不能当成没有测试要跑", () => {
    const broken = {
      列出命令失败: Object.entries(DOC_TESTS).map(([project, files]) => listReply(project, `${files.join("\n")}\n`, 1)),
      一行都没有: Object.keys(DOC_TESTS).map((project) => listReply(project, "", 0)),
      只有空行: Object.keys(DOC_TESTS).map((project) => listReply(project, "\n", 0)),
      测试没过: [...LISTED, { when: "reads-docs.", stdout: "", exitCode: 1 }],
    };
    const green = Object.entries(broken).flatMap(([name, replies]) =>
      simulateWorkflow(ci, "merge-group", { scopeOutput: "docs", replies })
        .filter((run) => projectOf(run) !== undefined && (projectOf(run) === "e2e" || run.comboIndex === 0) && !isRed(run))
        .map((run) => `${name}：${label(run)} 没红`),
    );
    expect(green).toEqual([]);
  });

  it("判范围的输出不是恰好 docs（空的、full、认不出的值）时，跟没有输出一样跑全套", () => {
    for (const [scenario, outputs] of [["pr-normal", ["full"]], ["merge-group", ["", "full", "docs-only"]]] as const) {
      const full = fullRun(scenario);
      expect(full.filter((run) => projectOf(run) !== undefined).flatMap((run) => scopeStepProblems(run, scenario))).toEqual([]);
      expect(full.flatMap((run) => callsOf(run, false)).filter((c) => hasToken(c.call, LIST_SCRIPT))).toEqual([]);
      for (const scopeOutput of outputs) {
        expect(simulateWorkflow(ci, scenario, { scopeOutput, replies: LISTED }), scopeOutput).toEqual(full);
      }
    }
  });
});

/** 装依赖之前就要能跑：除了 Node 自带模块和相对引用，谁引别的包就报错。 */
const ONLY_BUILTINS = `data:text/javascript,${encodeURIComponent(
  `import { isBuiltin, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (!isBuiltin(specifier) && !/^(?:[./]|file:|data:)/.test(specifier)) throw new Error("没装依赖时引不到 " + specifier);
  return next(specifier, context);
} });`,
)}`;
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Bot",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test Bot",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
let work = "";
let repo = "";
let base = "";

const git = (...args: readonly string[]): Promise<string> => runRealGit("git", repo, args, GIT_ENV);

function write(path: string, content = `${path} 的内容\n第二行\n第三行\n`): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

async function commit(): Promise<string> {
  await git("add", "-A");
  await git("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "改动");
  return git("rev-parse", "HEAD");
}

let decided = 0;

async function decide(args: readonly string[]): Promise<{ readonly scope: string; readonly stderr: string }> {
  decided += 1;
  const output = join(work, `output-${String(decided)}`);
  appendFileSync(output, "earlier=1\n");
  const argv = ["--import", ONLY_BUILTINS, join(REPO_ROOT, DECIDE_SCRIPT), ...args];
  const res = await spawnCommand({ bin: process.execPath, args: argv, cwd: repo, env: { ...process.env, GITHUB_OUTPUT: output } });
  const [first, ...rest] = readFileSync(output, "utf8").trimEnd().split("\n");
  const scope = res.code === 0 && first === "earlier=1" ? rest.join("｜") : `退出码 ${String(res.code)}：${res.stderr.slice(0, 300)}`;
  return { scope, stderr: res.stderr };
}

/** 从基准出发的一次改动：写（路径 → 内容）、删、改名（旧 → 新）、换成软链接（路径 → 指向）。 */
interface Change {
  readonly write?: Readonly<Record<string, string>>;
  readonly remove?: readonly string[];
  readonly rename?: Readonly<Record<string, string>>;
  readonly link?: Readonly<Record<string, string>>;
}

function applyChange(change: Change): void {
  for (const path of [...(change.remove ?? []), ...Object.keys(change.link ?? {})]) rmSync(join(repo, path), { force: true });
  for (const [path, content] of Object.entries(change.write ?? {})) write(path, content);
  for (const [from, to] of Object.entries(change.rename ?? {})) renameSync(join(repo, from), join(repo, to));
  for (const [path, target] of Object.entries(change.link ?? {})) symlinkSync(target, join(repo, path));
}

const EDITED = "**结论。**改过了，见 README。\n";
const DOCS_CHANGES: Readonly<Record<string, Change>> = {
  "docs 下和根目录的 .md，含中文名和带空格的名字": { write: { "docs/guide/a.md": EDITED, "docs/说明/新 文档.md": EDITED, "README.md": EDITED } },
  "删掉一篇、改名一篇文档": { remove: ["docs/old.md"], rename: { "docs/move-me.md": "docs/guide/移过来 的.md" } },
};
const FULL_CHANGES: Readonly<Record<string, Change>> = {
  空提交: {},
  "openapi.json 是接口产物": { write: { "docs/reference/openapi.json": "{}\n" } },
  "docs/design 下的 .html": { write: { "docs/design/board.html": EDITED } },
  "packages 下的 .md": { write: { "packages/sample/docs/README.md": EDITED } },
  "目录名只是以 docs 开头": { write: { "docs-site/a.md": EDITED } },
  文档加一个代码文件: { write: { "docs/guide/a.md": EDITED, "packages/sample/index.ts": EDITED } },
  "docs 下中文名的代码文件": { write: { "docs/guide/a.md": EDITED, "docs/说明/示例 代码.ts": EDITED } },
  "代码文件改名成 docs 下的 .md": { rename: { "packages/sample/code.ts": "docs/code.md" } },
  "docs 下的 .md 改名成代码文件": { rename: { "docs/move-me.md": "packages/sample/moved.ts" } },
  文档加删掉一个代码文件: { write: { "README.md": EDITED }, remove: ["packages/sample/code.ts"] },
  ".md 变成软链接": { link: { "docs/guide/a.md": "../../packages/sample/code.ts" } },
  "新加一个 .md 软链接": { link: { "docs/link.md": "../packages/sample/code.ts" } },
};

describe("#1256 第 3 件：判是不是纯文档（真 git 仓库，不装依赖）", () => {
  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "orca-docs-scope-"));
    repo = join(work, "repo");
    mkdirSync(repo);
    await git("init", "-q");
    for (const path of ["README.md", "docs/guide/a.md", "docs/old.md", "docs/move-me.md", "docs/reference/openapi.json"]) write(path);
    for (const path of ["docs/design/board.html", "packages/sample/docs/README.md", "packages/sample/code.ts"]) write(path);
    base = await commit();
  });

  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it("全是真实文档才写 docs；混进别的、改名、软链接、空改动、基准不是头的祖先、算不出来，都写 full", async () => {
    const cases: { readonly name: string; readonly args: readonly string[]; readonly want: string }[] = [];
    const heads: string[] = [];
    for (const [name, change] of [...Object.entries(DOCS_CHANGES), ...Object.entries(FULL_CHANGES)]) {
      await git("checkout", "-q", "--detach", base);
      applyChange(change);
      const head = await commit();
      heads.push(head);
      cases.push({ name, args: ["--base", base, "--head", head], want: name in DOCS_CHANGES ? "scope=docs" : "scope=full" });
    }
    const [one = "", other = ""] = heads; // 前两个是各自独立的纯文档改动
    const full = (name: string, from: string, to: string) => ({ name, args: ["--base", from, "--head", to], want: "scope=full" });
    cases.push(full("基准就是头", one, one), full("基准不是头的祖先", other, one), full("基准找不到", "f".repeat(40), one), full("头找不到", base, "f".repeat(40)));
    const got = await Promise.all(cases.map(async ({ name, args }) => [name, (await decide(args)).scope] as const));
    expect(Object.fromEntries(got)).toEqual(Object.fromEntries(cases.map(({ name, want }) => [name, want])));
  });

  it("参数缺了或为空：写 full，原因打到 stderr", async () => {
    const argLists = [[], ["--base", base], ["--head", base], ["--base", "", "--head", base], ["--base", base, "--head", ""]];
    const got = await Promise.all(argLists.map(decide));
    expect(got.map(({ scope, stderr }) => ({ scope, explained: stderr.trim().length > 0 }))).toEqual(
      argLists.map(() => ({ scope: "scope=full", explained: true })),
    );
  });
});

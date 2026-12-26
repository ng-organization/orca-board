import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { commitTestFile, createIsolatedToolBin, runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";

export const REPO_ROOT: string = resolve(import.meta.dirname, "../../..");
export const REAL_CHECK_PUSH_ENTRY: string = join(REPO_ROOT, "tools/quality/push/check-push.ts");
export const ALL_STEPS = ["lint", "unused", "dup", "layout", "glossary", "deps", "comments", "typecheck-root", "typecheck-board"] as const;
export type StepId = (typeof ALL_STEPS)[number];

export type StepBehavior =
  | { readonly kind: "pass" }
  | { readonly kind: "exit"; readonly code: number; readonly message?: string }
  | { readonly kind: "signal"; readonly signal: "SIGTERM" | "SIGKILL" }
  | { readonly kind: "custom-module"; readonly href: string };

export type StepPlanMap = Readonly<Partial<Record<StepId, StepBehavior>>>;

const StepInvocationSchema = z.object({
  step: z.enum(ALL_STEPS),
  args: z.array(z.string()),
  cwd: z.string(),
  ci: z.string(),
  githubActions: z.string(),
  outerQueueToken: z.string(),
});
export type StepInvocation = z.infer<typeof StepInvocationSchema>;

const PnpmCallSchema = z.object({ args: z.array(z.string()), cwd: z.string() });

export interface PushFixtureSuite {
  readonly suiteRoot: string;
  readonly binDir: string;
  readonly realGitPath: string;
  readonly donorNodeModules: string;
  readonly templateRoot: string;
  runSeq: number;
}

export interface IsolatedPushRepo {
  readonly suite: PushFixtureSuite;
  readonly runRoot: string;
  readonly repoDir: string;
  readonly probeDir: string;
}

export interface CheckPushRunResult {
  readonly entryExists: boolean;
  readonly exitCode: number | null;
  readonly output: string;
  readonly invocations: readonly StepInvocation[];
  readonly pnpmCalls: readonly z.infer<typeof PnpmCallSchema>[];
}

async function writeFilesMap(rootDir: string, entries: Readonly<Record<string, string>>): Promise<void> {
  for (const [rel, text] of Object.entries(entries)) {
    await mkdir(dirname(join(rootDir, rel)), { recursive: true });
    await writeFile(join(rootDir, rel), text, "utf8");
  }
}

function buildProbeRunnerMjs(): string {
  return [
    'import { appendFileSync, readFileSync, writeSync } from "node:fs";',
    'import { join } from "node:path";',
    "export async function runStepProbe(rawKind) {",
    "  const dir = process.env.ORCA_CHECK_PUSH_PROBE_DIR;",
    '  if (!dir) { writeSync(2, "missing probe dir\\n"); process.exit(98); }',
    "  const args = process.argv.slice(2);",
    '  const step = rawKind !== "tsc" ? rawKind : (args.some((a) => a.includes("apps/board")) ? "typecheck-board" : "typecheck-root");',
    '  const rec = { step, args, cwd: process.cwd(), ci: process.env.CI ?? "", githubActions: process.env.GITHUB_ACTIONS ?? "", outerQueueToken: process.env.ORCA_TEST_OUTER_QUEUE_TOKEN ?? "" };',
    '  appendFileSync(join(dir, "invocations.jsonl"), JSON.stringify(rec) + "\\n");',
    '  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"))[step] ?? { kind: "pass" };',
    '  if (plan.kind === "pass") process.exit(0);',
    '  if (plan.kind === "exit") { if (plan.message) writeSync(2, plan.message + "\\n"); process.exit(plan.code); }',
    '  if (plan.kind === "signal") { setInterval(() => {}, 10000); process.kill(process.pid, plan.signal); return; }',
    '  if (plan.kind === "custom-module") { const m = await import(plan.href); await m.runCustomStep(step); }',
    "}",
  ].join("\n");
}

function buildLauncher(href: string, kind: string): string {
  return `#!/usr/bin/env node\nimport(${JSON.stringify(href)}).then((m) => m.runStepProbe(${JSON.stringify(kind)})).catch((e) => { console.error(e); process.exit(1); });\n`;
}

async function setupDonorNodeModules(donorRoot: string, href: string): Promise<string> {
  const nm = join(donorRoot, "node_modules");
  await mkdir(join(nm, ".bin"), { recursive: true });
  await mkdir(join(nm, "@orca-board"), { recursive: true });
  await writeFilesMap(nm, {
    ".modules.yaml": "layoutVersion: 5\n",
    ".cache/marker.json": '{"untouched":true}\n',
    "eslint/lib/api.js": "const RE = /\\.(?:[cm]?[jt]s|[jt]sx)$/u;\nexports.ESLint = class { async calculateConfigForFile(f) { return RE.test(String(f)) ? { rules: {} } : undefined; } };\n",
    "eslint/package.json": '{"name":"eslint","type":"commonjs","main":"./lib/api.js","bin":{"eslint":"./bin/eslint.js"}}\n',
    "knip/package.json": '{"name":"knip","type":"module","bin":{"knip":"bin/knip.js"}}\n',
    "dependency-cruiser/package.json": '{"name":"dependency-cruiser","type":"module","bin":{"depcruise":"bin/dependency-cruise.mjs"}}\n',
    "typescript/package.json": '{"name":"typescript","bin":{"tsc":"./bin/tsc"}}\n',
  });
  await symlink(await realpath(join(REPO_ROOT, "node_modules/zod")), join(nm, "zod"));
  await symlink(join(REPO_ROOT, "packages/contract"), join(nm, "@orca-board/contract"));
  await symlink(join(REPO_ROOT, "packages/host-runtime"), join(nm, "@orca-board/host-runtime"));
  const bins = [
    ["eslint", "eslint", "bin/eslint.js", "lint"],
    ["knip", "knip", "bin/knip.js", "unused"],
    ["dependency-cruiser", "depcruise", "bin/dependency-cruise.mjs", "deps"],
    ["typescript", "tsc", "bin/tsc", "tsc"],
  ] as const;
  for (const [pkg, bin, rel, kind] of bins) {
    await mkdir(dirname(join(nm, pkg, rel)), { recursive: true });
    await writeExecutableScript(join(nm, pkg, rel), buildLauncher(href, kind));
    await symlink(`../${pkg}/${rel}`, join(nm, ".bin", bin));
  }
  return nm;
}

async function setupExtraBins(binDir: string): Promise<void> {
  for (const name of ["sh", "ps", "kill"]) {
    const found = [`/bin/${name}`, `/usr/bin/${name}`].find((p) => existsSync(p));
    if (found !== undefined && !existsSync(join(binDir, name))) await symlink(found, join(binDir, name));
  }
  await writeExecutableScript(
    join(binDir, "pnpm"),
    '#!/usr/bin/env node\nconst fs = require("node:fs"), p = require("node:path"), d = process.env.ORCA_CHECK_PUSH_PROBE_DIR;\nif (d) fs.appendFileSync(p.join(d, "pnpm-calls.jsonl"), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");\nprocess.stderr.write("[FORBIDDEN_PNPM_INVOKED]\\n"); process.exit(97);\n',
  );
}

async function seedTemplateGitHistory(gitBin: string, root: string, href: string, env: Readonly<Record<string, string>>): Promise<void> {
  const remoteDir = join(root, "origin.git");
  const repoDir = join(root, "repo");
  const commit = (msg: string): Promise<string> =>
    runRealGit(gitBin, repoDir, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", msg], env);
  await runRealGit(gitBin, root, ["init", "-q", "--bare", "-b", "main", remoteDir], env);
  await runRealGit(gitBin, root, ["init", "-q", "-b", "main", repoDir], env);
  await runRealGit(gitBin, remoteDir, ["config", "maintenance.auto", "false"], env);
  await runRealGit(gitBin, remoteDir, ["config", "gc.auto", "0"], env);
  await runRealGit(gitBin, remoteDir, ["config", "receive.autogc", "false"], env);
  await runRealGit(gitBin, repoDir, ["config", "maintenance.auto", "false"], env);
  await runRealGit(gitBin, repoDir, ["config", "gc.auto", "0"], env);
  await runRealGit(gitBin, repoDir, ["remote", "add", "origin", "../origin.git"], env);
  await writeFilesMap(repoDir, {
    ".git/info/exclude": "/tools/quality/push/check-push*.ts\n!/tools/quality/push/*.test.ts\n!/tools/quality/push/*-test-fixture.ts\n",
    ".gitignore": "node_modules\n",
    "GLOSSARY.md": "# orca-board\n",
    "tools/quality/knip.json": "{}\n",
    "package.json": '{"name":"orca-check-push-sample","private":true,"type":"module","scripts":{}}\n',
    "tsconfig.json": '{"compilerOptions":{"noEmit":true,"strict":true},"include":["packages/**/*.ts"]}\n',
    "apps/board/tsconfig.json": '{"compilerOptions":{"noEmit":true,"strict":true},"include":["src/**/*.tsx"]}\n',
    "eslint.config.ts": 'export default [{ files: ["**/*.{ts,tsx,js,mjs,cjs,mts,cts}"] }];\n',
    ".dependency-cruiser.mjs": "export default { forbidden: [] };\n",
    "packages/sample/src/unchanged.ts": "export const unchangedValue = 1;\n",
    "packages/sample/src/to-delete.ts": "export const obsoleteValue = 2;\n",
    "apps/board/src/BoardView.tsx": 'export function BoardView(): string { return "base"; }\n',
    "tools/quality/check-dup.ts": buildLauncher(href, "dup"),
    "tools/layout/check-layout.ts": buildLauncher(href, "layout"),
    "tools/docs/glossary/check-glossary.ts": buildLauncher(href, "glossary"),
    "tools/quality/check-comments.ts": buildLauncher(href, "comments"),
  });
  for (const rel of ["tools/run-with-ci-env.ts", "tools/ci-guards/ci-env/ci-env.ts", "tools/quality/check-shared.ts"]) {
    await mkdir(dirname(join(repoDir, rel)), { recursive: true });
    await cp(join(REPO_ROOT, rel), join(repoDir, rel));
  }
  await cp(join(REPO_ROOT, "tools/quality/lint"), join(repoDir, "tools/quality/lint"), {
    recursive: true,
    filter: (src) => !src.endsWith(".test.ts"),
  });
  await runRealGit(gitBin, repoDir, ["add", "-A"], env);
  await commit("base");
  await runRealGit(gitBin, repoDir, ["push", "-q", "-u", "origin", "main"], env);
  await commitTestFile({ realGitPath: gitBin, repoDir, env, fileName: "packages/sample/src/upstream-only.ts", content: "export const u = 9;\n", message: "up" });
  await runRealGit(gitBin, repoDir, ["push", "-q", "origin", "main"], env);
  await runRealGit(gitBin, repoDir, ["checkout", "-q", "-b", "chore/feature", "HEAD~1"], env);
  await unlink(join(repoDir, "packages/sample/src/to-delete.ts"));
  await writeFilesMap(repoDir, {
    "apps/board/src/BoardView.tsx": 'export function BoardView(): string { return "edited"; }\n',
    "packages/sample/src/changed.ts": "export const changedValue = 3;\n",
    "docs/notes.md": "# notes\n",
  });
  await runRealGit(gitBin, repoDir, ["add", "-A"], env);
  await commit("feat");
}

export async function copyRealCheckPushModules(repoDir: string): Promise<boolean> {
  if (!existsSync(REAL_CHECK_PUSH_ENTRY)) return false;
  await mkdir(join(repoDir, "tools/quality/push"), { recursive: true });
  for (const entry of readdirSync(join(REPO_ROOT, "tools/quality/push"))) {
    const ok = entry.startsWith("check-push") && entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith("-test-fixture.ts");
    if (ok) await cp(join(REPO_ROOT, "tools/quality/push", entry), join(repoDir, "tools/quality/push", entry));
  }
  return true;
}

export async function createPushFixtureSuite(): Promise<PushFixtureSuite> {
  const suiteRoot = await mkdtemp(join(tmpdir(), "orca-check-push-suite-"));
  const { binDir, realGitPath } = await createIsolatedToolBin({ dir: join(suiteRoot, "bin"), hostEnv: process.env, includeGit: true });
  if (realGitPath === null) throw new Error("未找到真 git");
  await setupExtraBins(binDir);
  const runnerPath = join(suiteRoot, "probe-runner.mjs");
  await writeFile(runnerPath, buildProbeRunnerMjs(), "utf8");
  const href = pathToFileURL(runnerPath).href;
  const donorNodeModules = await setupDonorNodeModules(join(suiteRoot, "donor"), href);
  const templateRoot = join(suiteRoot, "template");
  const gitHome = join(suiteRoot, "git-home");
  await mkdir(templateRoot, { recursive: true });
  await mkdir(gitHome, { recursive: true });
  await seedTemplateGitHistory(realGitPath, templateRoot, href, { HOME: gitHome, PATH: binDir });
  return { suiteRoot, binDir, realGitPath, donorNodeModules, templateRoot, runSeq: 0 };
}

export async function disposePushFixtureSuite(suite: PushFixtureSuite): Promise<void> {
  await rm(suite.suiteRoot, { recursive: true, force: true });
}

export async function prepareIsolatedRun(suite: PushFixtureSuite, options?: { readonly ownNodeModulesCopy?: boolean }): Promise<IsolatedPushRepo> {
  suite.runSeq += 1;
  const runRoot = join(suite.suiteRoot, `run-${String(suite.runSeq)}`);
  await cp(suite.templateRoot, runRoot, { recursive: true, verbatimSymlinks: true });
  const repoDir = join(runRoot, "repo");
  const probeDir = join(runRoot, "probe");
  await mkdir(probeDir, { recursive: true });
  const nmTarget = options?.ownNodeModulesCopy === true ? join(runRoot, "local-nm") : suite.donorNodeModules;
  if (options?.ownNodeModulesCopy === true) await cp(suite.donorNodeModules, nmTarget, { recursive: true, verbatimSymlinks: true });
  await symlink(nmTarget, join(repoDir, "node_modules"), "dir");
  return { suite, runRoot, repoDir, probeDir };
}

export function buildIsolatedEnv(isolated: IsolatedPushRepo): Record<string, string | undefined> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:VITEST|GITHUB_|CI$)/u.test(k)));
  return { ...inherited, HOME: join(isolated.runRoot, "home"), PATH: isolated.suite.binDir, NO_COLOR: "1", ORCA_CHECK_PUSH_PROBE_DIR: isolated.probeDir };
}

export async function runCheckPush(
  isolated: IsolatedPushRepo,
  options?: { readonly plan?: StepPlanMap; readonly wrapperCommand?: readonly [string, ...(readonly string[])]; readonly cwd?: string; readonly beforeSpawn?: (repoDir: string) => Promise<void> },
): Promise<CheckPushRunResult> {
  const targetRepo = options?.cwd ?? isolated.repoDir;
  const entryExists = await copyRealCheckPushModules(targetRepo);
  await writeFilesMap(isolated.probeDir, { "plan.json": `${JSON.stringify(options?.plan ?? {})}\n`, "invocations.jsonl": "", "pnpm-calls.jsonl": "" });
  await options?.beforeSpawn?.(targetRepo);
  await mkdir(join(isolated.runRoot, "home"), { recursive: true });
  const cmd = options?.wrapperCommand ?? [process.execPath, "tools/quality/push/check-push.ts"];
  const res = await spawnCommand({ bin: cmd[0], args: cmd.slice(1), cwd: targetRepo, env: buildIsolatedEnv(isolated) });
  const invRaw = await readFile(join(isolated.probeDir, "invocations.jsonl"), "utf8");
  const pnpmRaw = await readFile(join(isolated.probeDir, "pnpm-calls.jsonl"), "utf8");
  return {
    entryExists,
    exitCode: res.code,
    output: stripVTControlCharacters(`${res.stdout}\n${res.stderr}`),
    invocations: invRaw.split("\n").filter((l) => l.length > 0).map((l) => parseJson(l, StepInvocationSchema)),
    pnpmCalls: pnpmRaw.split("\n").filter((l) => l.length > 0).map((l) => parseJson(l, PnpmCallSchema)),
  };
}

const PASS_RE = /(?:通过|完成|跳过|无需|\bPASS\b|✓|✔)/iu;
const FAIL_RE = /(?:失败|未通过|没通过|不通过|出错|异常|终止|信号|起不来|启动|\bFAIL\b|\bERROR\b|✗|✘|×|❌|红)/iu;
const MATCHERS: readonly [StepId, RegExp][] = [
  ["lint", /(?:^|[^a-z])e?slint(?:$|[^a-z])/iu],
  ["unused", /死代码|未用|check:unused|\bunused\b|\bknip\b/iu],
  ["dup", /重复|check:dup|check-dup|\bdup\b|\bjscpd\b/iu],
  ["layout", /目录|布局|check:layout|check-layout|\blayout\b/iu],
  ["glossary", /词汇|check:glossary|check-glossary|\bglossary\b/iu],
  ["deps", /边界|模块依赖|check:deps|\bdeps\b|\bdepcruise\b/iu],
  ["comments", /注释|check:comments|check-comments|\bcomments\b/iu],
];

function matchClauseSteps(clause: string): readonly StepId[] {
  if (PASS_RE.test(clause) && !FAIL_RE.test(clause)) return [];
  const matched = MATCHERS.filter(([, re]) => re.test(clause)).map(([step]) => step);
  if (/类型检查|typecheck|\btsc\b|tsconfig/iu.test(clause)) {
    matched.push(/apps\/board|看板|\bboard\b/iu.test(clause) ? "typecheck-board" : "typecheck-root");
  }
  return matched;
}

function collectFailureLines(output: string): readonly string[] {
  const lines: string[] = [];
  let inList = false;
  for (const raw of output.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) { inList = false; continue; }
    const isFail = FAIL_RE.test(line);
    if (PASS_RE.test(line) && !isFail) continue;
    if (isFail && /[：:]$/u.test(line)) inList = true;
    if (isFail || (inList && /^[-*•\d]/u.test(line))) lines.push(line);
  }
  return lines;
}

export function detectReportedFailedSteps(output: string): ReadonlySet<StepId> {
  const found = new Set<StepId>();
  for (const line of collectFailureLines(output)) {
    for (const clause of line.split(/[、，,；;]/u)) {
      for (const step of matchClauseSteps(clause)) found.add(step);
    }
  }
  return found;
}

export function collectLintedTargets(invocations: readonly StepInvocation[], repoDir: string): readonly string[] {
  const valueFlags = new Set(["-c", "--config", "-f", "--format", "--max-warnings", "--rule", "--parser"]);
  const targets: string[] = [];
  for (const inv of invocations.filter((item) => item.step === "lint")) {
    let posOnly = false;
    for (let i = 0; i < inv.args.length; i += 1) {
      const arg = inv.args[i] ?? "";
      if (posOnly || !arg.startsWith("-")) targets.push(relative(repoDir, resolve(inv.cwd, arg)).split("\\").join("/"));
      else if (arg === "--") posOnly = true;
      else if (valueFlags.has(arg)) i += 1;
    }
  }
  return [...new Set(targets)].sort();
}

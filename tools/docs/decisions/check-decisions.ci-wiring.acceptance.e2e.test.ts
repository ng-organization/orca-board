// #218 验收预写：第 9 条（CI 接线）。读真仓库的 .github/workflows/ci.yml 和 package.json，不认具体写法、只认效果：
// 按 pull_request、merge_group、push 到 refs/heads/main、push 到别的分支四种事件，算出各步的 if 和 env（只认 GitHub 表达式里的
// 比较、与或非、括号、字面量、上下文取值和 startsWith/endsWith/contains/success/always/failure/cancelled），
// 把跑 check:decisions 的那一步的 run 交给 bash 执行，pnpm 换成只记参数的替身，看 --base 传了什么。
// push 时一次都不跑：合进主干那一遍测的是合并队列里刚全绿的同一个提交（#1344）；别的分支推送本来就不触发 ci.yml。
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { loadCi, type ScenarioName } from "../../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { stepsRunWhenGreen } from "../../ci-guards/static-report/ci-workflow-run-job.e2e-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-218-ci-");
const SHA = { mergeBase: "a".repeat(40), base: "b".repeat(40), head: "c".repeat(40), before: "d".repeat(40), prBefore: "e".repeat(40), mergeGroupBase: "f".repeat(40) };
const FAKE_PNPM = "#!/usr/bin/env bash\n{ printf '%s\\x1f' \"$@\"; printf '\\x1e'; } >> \"$FAKE_PNPM_LOG\"\n";
const workDirs: string[] = [];

const ScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
const EnvSchema = z.record(z.string(), ScalarSchema).optional();
const IfSchema = z.union([z.string(), z.boolean()]).optional();
const StepSchema = z.object({ if: IfSchema, env: EnvSchema, run: z.string().optional() });
const WorkflowSchema = z.object({
  env: EnvSchema,
  jobs: z.record(z.string(), z.object({ if: IfSchema, env: EnvSchema, steps: z.array(StepSchema) })),
});
const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });
type Step = z.infer<typeof StepSchema>;
type RawEnv = z.infer<typeof EnvSchema>;
type Value = string | number | boolean | null;
type Context = Readonly<Record<string, unknown>>;

afterEach(async () => {
  for (const dir of workDirs.splice(0)) {
    if (dir.startsWith(WORK_PREFIX)) await rm(dir, { recursive: true, force: true });
  }
});

// ---- GitHub 表达式：只做本检查用得到的那一小块 ----

interface Token {
  readonly kind: "num" | "str" | "op" | "id";
  readonly text: string;
}

interface Cursor {
  readonly tokens: readonly Token[];
  pos: number;
  readonly context: Context;
}

const TOKEN_RE = /\s*(?:(\d+(?:\.\d+)?)|'((?:[^']|'')*)'|(==|!=|&&|\|\||[!(),])|([A-Za-z_][\w.-]*))/uy;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const text = source.trim();
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < text.length) {
    const match = TOKEN_RE.exec(text);
    if (match === null) throw new Error(`替身读不懂这个表达式：${source}`);
    const [, num, str, op, id] = match;
    if (num !== undefined) tokens.push({ kind: "num", text: num });
    else if (str !== undefined) tokens.push({ kind: "str", text: str.replaceAll("''", "'") });
    else if (op !== undefined) tokens.push({ kind: "op", text: op });
    else tokens.push({ kind: "id", text: id ?? "" });
  }
  return tokens;
}

function asText(value: Value | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

function truthy(value: Value): boolean {
  return !(value === null || value === false || value === 0 || value === "" || Number.isNaN(value));
}

function toNumber(value: Value): number {
  if (value === null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  return value.trim() === "" ? 0 : Number(value);
}

function looseEquals(a: Value, b: Value): boolean {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return toNumber(a) === toNumber(b);
}

const FUNCTIONS: Readonly<Record<string, (args: readonly Value[]) => Value>> = {
  success: () => true,
  always: () => true,
  failure: () => false,
  cancelled: () => false,
  startsWith: ([a, b]) => asText(a).toLowerCase().startsWith(asText(b).toLowerCase()),
  endsWith: ([a, b]) => asText(a).toLowerCase().endsWith(asText(b).toLowerCase()),
  contains: ([a, b]) => asText(a).toLowerCase().includes(asText(b).toLowerCase()),
};

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function lookup(name: string, context: Context): Value {
  if (name === "true" || name === "false") return name === "true";
  if (name === "null") return null;
  let current: unknown = context;
  for (const key of name.split(".")) current = isRecord(current) ? current[key] : undefined;
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean" ? current : null;
}

function isOp(cursor: Cursor, text: string): boolean {
  const token = cursor.tokens[cursor.pos];
  return token?.kind === "op" && token.text === text;
}

function take(cursor: Cursor, text?: string): Token {
  const token = cursor.tokens[cursor.pos];
  if (token === undefined || (text !== undefined && token.text !== text)) {
    throw new Error(`替身读表达式时在第 ${String(cursor.pos)} 个记号处卡住`);
  }
  cursor.pos += 1;
  return token;
}

function parseArgs(cursor: Cursor): Value[] {
  take(cursor, "(");
  const args: Value[] = [];
  while (!isOp(cursor, ")")) {
    args.push(parseOr(cursor));
    if (isOp(cursor, ",")) take(cursor, ",");
  }
  take(cursor, ")");
  return args;
}

function parsePrimary(cursor: Cursor): Value {
  const token = take(cursor);
  if (token.kind === "num") return Number(token.text);
  if (token.kind === "str") return token.text;
  if (token.kind === "op") {
    if (token.text !== "(") throw new Error(`替身读表达式时遇到多余的「${token.text}」`);
    const inner = parseOr(cursor);
    take(cursor, ")");
    return inner;
  }
  if (!isOp(cursor, "(")) return lookup(token.text, cursor.context);
  const fn = FUNCTIONS[token.text];
  if (fn === undefined) throw new Error(`替身不认识函数 ${token.text}()`);
  return fn(parseArgs(cursor));
}

function parseUnary(cursor: Cursor): Value {
  if (!isOp(cursor, "!")) return parsePrimary(cursor);
  take(cursor, "!");
  return !truthy(parseUnary(cursor));
}

function parseEquality(cursor: Cursor): Value {
  let left = parseUnary(cursor);
  while (isOp(cursor, "==") || isOp(cursor, "!=")) {
    const equal = take(cursor).text === "==";
    left = looseEquals(left, parseUnary(cursor)) === equal;
  }
  return left;
}

function parseAnd(cursor: Cursor): Value {
  let left = parseEquality(cursor);
  while (isOp(cursor, "&&")) {
    take(cursor, "&&");
    const right = parseEquality(cursor);
    left = truthy(left) ? right : left;
  }
  return left;
}

function parseOr(cursor: Cursor): Value {
  let left = parseAnd(cursor);
  while (isOp(cursor, "||")) {
    take(cursor, "||");
    const right = parseAnd(cursor);
    left = truthy(left) ? left : right;
  }
  return left;
}

function evaluate(source: string, context: Context): Value {
  const cursor: Cursor = { tokens: tokenize(source), pos: 0, context };
  const value = parseOr(cursor);
  if (cursor.pos !== cursor.tokens.length) throw new Error(`替身没读完这个表达式：${source}`);
  return value;
}

function evaluateIf(condition: string | boolean | undefined, context: Context): boolean {
  if (condition === undefined || typeof condition === "boolean") return condition ?? true;
  const inner = /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(condition)?.[1] ?? condition;
  return truthy(evaluate(inner, context));
}

function evaluateEnv(raw: RawEnv, context: Context): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw ?? {}).map(([key, value]) => [
      key,
      typeof value === "string"
        ? value.replace(/\$\{\{([\s\S]*?)\}\}/gu, (...match: string[]) => asText(evaluate(match[1] ?? "", context)))
        : String(value),
    ]),
  );
}

// ---- 四种事件下跑那一步 ----

/** 步骤跑不跑照整个任务全绿走一遍认：static 的步骤条件要看前面步骤的结果，单看这一步判不出来。 */
function scenarioOf(scenario: Scenario): ScenarioName {
  if (scenario.event === "merge_group") return "merge-group";
  if (scenario.event === "push") return "push-main";
  return scenario.mode === "normal" ? "pr-normal" : "pr-check-adjustment";
}

interface Scenario {
  readonly name: string;
  readonly event: "pull_request" | "merge_group" | "push";
  readonly ref: string;
  readonly mode: string;
  /** 每跑一次记下传给 --base 的值；空数组就是一次都不跑。 */
  readonly expectedBases: readonly string[];
}

function contextFor(scenario: Scenario, env: Readonly<Record<string, string>>): Context {
  const isPr = scenario.event === "pull_request";
  const outputs = { mode: scenario.mode, is_bug: "false", base_sha: SHA.base, merge_base_sha: SHA.mergeBase, head_sha: SHA.head };
  return {
    github: {
      event_name: scenario.event,
      ref: scenario.ref,
      sha: SHA.head,
      base_ref: isPr ? "main" : "",
      event: {
        before: isPr ? SHA.prBefore : SHA.before,
        after: SHA.head,
        pull_request: isPr ? { base: { sha: SHA.base } } : null,
        merge_group: scenario.event === "merge_group" ? { base_sha: SHA.mergeGroupBase, head_sha: SHA.head } : null,
      },
    },
    steps: isPr ? { pr_guard: { outputs } } : {},
    env,
    secrets: { GITHUB_TOKEN: "fixture-token" },
  };
}

async function loadSteps(): Promise<Step[]> {
  const workflow = WorkflowSchema.parse(parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
  return Object.values(workflow.jobs).flatMap((job) => job.steps);
}

function decisionsCalls(log: string): (string | null)[] {
  const calls = log.split("\x1e").filter((record) => record.length > 0).map((record) => record.split("\x1f").slice(0, -1));
  return calls.filter((args) => args.includes("check:decisions")).map((args) => {
    const rest = args.slice(args.indexOf("check:decisions") + 1).filter((arg) => arg !== "--");
    const at = rest.indexOf("--base");
    if (at >= 0) return rest[at + 1] ?? "";
    const inline = rest.find((arg) => arg.startsWith("--base="));
    return inline === undefined ? null : inline.slice("--base=".length);
  });
}

async function runStep(work: string, step: Step, scenario: Scenario, env: Readonly<Record<string, string>>): Promise<(string | null)[]> {
  const log = join(work, "pnpm.log");
  const script = join(work, "step.sh");
  await writeFile(log, "");
  await writeFile(script, step.run ?? "");
  const shellEnv = {
    PATH: `${join(work, "bin")}:${process.env["PATH"] ?? ""}`,
    HOME: work,
    FAKE_PNPM_LOG: log,
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: scenario.event,
    GITHUB_REF: scenario.ref,
    GITHUB_SHA: SHA.head,
    RUNNER_TEMP: work,
    ...env,
  };
  const result = await new Promise<{ code: number; output: string }>((resolveRun, rejectRun) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], { cwd: work, env: shellEnv, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({ code: code ?? 1, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
  expect(result.code, `这一步在替身里跑失败了：${result.output}`).toBe(0);
  return decisionsCalls(await readFile(log, "utf8"));
}

async function simulate(scenario: Scenario): Promise<(string | null)[]> {
  const work = await mkdtemp(WORK_PREFIX);
  workDirs.push(work);
  await mkdir(join(work, "bin"));
  await writeFile(join(work, "bin", "pnpm"), FAKE_PNPM);
  await chmod(join(work, "bin", "pnpm"), 0o755);
  const workflow = WorkflowSchema.parse(parseYaml(await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")));
  const bases: (string | null)[] = [];
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    const jobEnv = { ...evaluateEnv(workflow.env, contextFor(scenario, {})), ...evaluateEnv(job.env, contextFor(scenario, {})) };
    const context = contextFor(scenario, jobEnv);
    const steps = evaluateIf(job.if, context) ? job.steps.filter((step) => step.run?.includes("check:decisions") === true) : [];
    const ran = steps.length === 0 ? new Set<string>() : stepsRunWhenGreen(loadCi(), jobId, scenarioOf(scenario));
    for (const step of steps.filter((candidate) => ran.has(candidate.run ?? ""))) {
      bases.push(...(await runStep(work, step, scenario, { ...jobEnv, ...evaluateEnv(step.env, context) })));
    }
  }
  return bases;
}

const SCENARIOS: readonly Scenario[] = [
  { name: "pull_request（普通 PR）", event: "pull_request", ref: "refs/pull/218/merge", mode: "normal", expectedBases: [SHA.mergeBase] },
  { name: "pull_request（检查调整 PR）", event: "pull_request", ref: "refs/pull/218/merge", mode: "check-adjustment", expectedBases: [SHA.mergeBase] },
  { name: "merge_group（合并队列）", event: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-218", mode: "", expectedBases: [SHA.mergeGroupBase] },
  { name: "push 到 refs/heads/main", event: "push", ref: "refs/heads/main", mode: "", expectedBases: [] },
  { name: "push 到别的分支", event: "push", ref: "refs/heads/chore/218-decisions-check", mode: "", expectedBases: [] },
];

it.each(SCENARIOS)("第 9 条：$name 时 pnpm run check:decisions 该跑的跑一次、--base 来源对，push 时一次都不跑（#1344）", async (scenario) => {
  expect(await simulate(scenario)).toEqual(scenario.expectedBases);
});

it("第 9 条：跑 check:decisions 的步骤，run 里不直接写表达式，值都经 env 传", async () => {
  const steps = (await loadSteps()).filter((step) => step.run?.includes("check:decisions") === true);
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.filter((step) => (step.run ?? "").includes("${{"))).toEqual([]);
});

it("第 9 条：package.json 有 check:decisions 跑 tools/docs/check-decisions.ts，并接进 check 那一串", async () => {
  const { scripts } = parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageSchema);
  expect(scripts["check:decisions"] ?? "").toContain("tools/docs/decisions/check-decisions.ts");
  expect((scripts["check"] ?? "").split("&&").map((part) => part.trim())).toContain("pnpm run check:decisions");
});

// #882 验收预写（单元测试，紧邻守卫，只读源码、不起子进程）：git-push.hooks.e2e.test.ts 里
// 「git 往 stderr 写警告、密钥紧跟标点、提交说明含密钥、仓库含 .gitleaksignore 时均不能绕过（#41）」偶发超过 e2e 20s 时限。
// 拆开计时（每个场景单独起夹具、只推一次，3 轮）：.gitleaksignore 1.1–1.4s，git stderr 警告 1.4–1.5s，
// punct.md 1.1–1.3s，提交说明含密钥约 1.1s；机器忙时同一场景到 4s。整条用例本机 6.3s，CI 绿的一次 9.1s。
// 一次替身 git push 要起两回 node（替身入口 + pre-push 钩子），21 个 git 子进程，并行两回 gitleaks；
// 其中 git --version 跑 3 回、remote url / cat-file / rev-list 各跑 2 回，重复部分约占一成，不是主因。
// 主因是 4 次完整 push 挤在一条 it() 里串行，负载一高就顶到 20s。
// AC-1：#41 的 4 个场景各占一条独立的 it()，每条只含一个场景、只经替身 git push 一次（不在循环或嵌套函数里），
//        用例之间靠 beforeEach 新建夹具、afterEach 清理。
// AC-2：4 个场景原有断言完整保留：退出码非 0；推前取 remoteRef、推后比对没变；.gitleaksignore 与 stderr 警告两条
//        stderr 含 github-pat，punct.md 与提交说明两条 stderr 不含假 Stripe 密钥明文；场景布置不变；其余 3 条用例一条不少。
// AC-3：不放宽：文件里没有跳过、独跑、待办占位、重跑或超时参数，it() 不带第三个参数；vitest e2e 时限仍 20s、重跑次数仍 0。
// 写法约定：断言写在 it() 自己的函数体里；推送和场景布置可以抽到本文件顶层的辅助函数里（只展开一层）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSync } from "vite";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const HOOKS_E2E_FILE = "tools/guard/git-push/git-push.hooks.e2e.test.ts";
const ISSUE_TAG = "#41";
const KEPT_TITLES: readonly string[] = [
  "仓库自带的 .git/hooks/pre-push 与局部 core.hooksPath 钩子照样会跑且按其退出码生效",
  "同一行带 gitleaks:allow 的假密钥与假私人词照样被拦（#37）",
  "本机 PATH 里已有 git 替身时，测试隔离环境结果不变且不会调到本机替身（#40）",
];
const SPLIT_CASE_COUNT = 4;
const ORIGINAL_E2E_TIMEOUT_MS = 20_000;
const TEST_FNS: ReadonlySet<string> = new Set(["it", "test"]);
const SUITE_FNS: ReadonlySet<string> = new Set(["describe", "suite"]);
const FORBIDDEN_MODIFIERS: ReadonlySet<string> = new Set(["skip", "only", "todo", "fails", "skipIf", "runIf"]);
const LOOP_TYPES: ReadonlySet<string> = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const REMOTE_REF = "await fx.remoteRef()";

interface Node { readonly type: string; readonly start: number; readonly end: number; readonly [key: string]: unknown }
interface TestCase { readonly title: string; readonly scope: string; readonly chain: readonly string[]; readonly argCount: number; readonly fn: Node | null }
interface PushSite { readonly call: Node; readonly weight: number; readonly repeated: boolean }
interface Assertion { readonly subject: string; readonly negated: boolean; readonly matcher: string; readonly expected: string; readonly start: number }
interface Ctx {
  readonly src: string; readonly program: Node; readonly helpers: ReadonlyMap<string, Node>; readonly pushWeights: ReadonlyMap<string, number>;
  readonly cases: readonly TestCase[]; readonly tokenNames: ReadonlySet<string>; readonly stripeNames: ReadonlySet<string>;
}
/** leaks 为真：stderr 要含 github-pat；为假：stderr 不许含假 Stripe 密钥明文。 */
interface Scenario { readonly label: string; readonly marker: RegExp; readonly leaksRuleId: boolean; readonly setup: (ctx: Ctx, roots: readonly Node[]) => readonly string[] }

const isNode = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && "type" in v && typeof v.type === "string" && "start" in v && typeof v.start === "number";
const nodesOf = (v: unknown): readonly Node[] => (Array.isArray(v) ? v.filter(isNode) : isNode(v) ? [v] : []);
const field = (n: Node | null | undefined, key: string): Node | null => nodesOf(n?.[key])[0] ?? null;
const argsOf = (n: Node | null | undefined): readonly Node[] => nodesOf(n?.["arguments"]);
const idName = (n: Node | null | undefined): string => (n?.type === "Identifier" && typeof n["name"] === "string" ? n["name"] : "");
const isFn = (n: Node | null | undefined): n is Node =>
  n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression" || n?.type === "FunctionDeclaration";
const unwrapAwait = (n: Node | null): Node | null => (n?.type === "AwaitExpression" ? field(n, "argument") : n);
const readRepoFile = (file: string): string => readFileSync(resolve(REPO_ROOT, file), "utf8");

function walk(n: Node, visit: (node: Node, path: readonly Node[]) => void, path: readonly Node[] = []): void {
  visit(n, path);
  const next = [...path, n];
  for (const [key, value] of Object.entries(n)) {
    if (key !== "start" && key !== "end") for (const child of nodesOf(value)) walk(child, visit, next);
  }
}

function findAll(roots: readonly Node[], pick: (n: Node) => boolean): readonly Node[] {
  const out: Node[] = [];
  for (const root of roots) walk(root, (n) => { if (pick(n)) out.push(n); });
  return out.sort((a, b) => a.start - b.start);
}

function calleeChain(callee: Node | null): readonly string[] {
  if (callee?.type === "Identifier") return [idName(callee)];
  if (callee?.type === "MemberExpression") return [...calleeChain(field(callee, "object")), idName(field(callee, "property"))];
  if (callee?.type === "CallExpression") return calleeChain(field(callee, "callee"));
  return [];
}

const chainOf = (n: Node): readonly string[] => (n.type === "CallExpression" ? calleeChain(field(n, "callee")) : []);
const callsNamed = (roots: readonly Node[], fnName: string): readonly Node[] =>
  findAll(roots, (n) => chainOf(n).at(-1) === fnName);

function code(ctx: Pick<Ctx, "src">, n: Node | null | undefined): string {
  return n === null || n === undefined ? "" : ctx.src.slice(n.start, n.end).replace(/\s+/gu, " ").trim();
}

function cooked(q: Node): string {
  const v = q["value"];
  return typeof v === "object" && v !== null && "cooked" in v && typeof v.cooked === "string" ? v.cooked : "";
}

function classify(ctx: Ctx, n: Node | null): string {
  const text = code(ctx, n);
  if (text === "buildFakeGitHubToken()" || ctx.tokenNames.has(text)) return "TOKEN";
  if (text === "buildFakeStripeKey()" || ctx.stripeNames.has(text)) return "STRIPE";
  return text;
}

/** 把字面量、模板串折成可比的形状：字面量取值，模板里的插值写成 {变量}，假密钥归一成 {TOKEN} / {STRIPE}。 */
function shape(ctx: Ctx, n: Node | null | undefined): string {
  const value = n?.["value"];
  if (n?.type === "Literal" && (typeof value === "string" || typeof value === "number")) return String(value);
  if (n?.type !== "TemplateLiteral") return `{${classify(ctx, n ?? null)}}`;
  const exprs = nodesOf(n["expressions"]);
  return nodesOf(n["quasis"]).map((q, i) => cooked(q) + (i < exprs.length ? `{${classify(ctx, exprs[i] ?? null)}}` : "")).join("");
}

function titleOf(n: Node | null | undefined): string {
  const value = n?.["value"];
  if (n?.type === "Literal" && typeof value === "string") return value;
  return n?.type === "TemplateLiteral" ? nodesOf(n["quasis"]).map(cooked).join("{}") : "";
}

function namesBoundTo(ctx: Pick<Ctx, "src" | "program">, initCode: string, roots?: readonly Node[]): readonly Node[] {
  return findAll(roots ?? [ctx.program], (n) => n.type === "VariableDeclarator" && code(ctx, field(n, "init")) === initCode);
}

function declaredFor(roots: readonly Node[], call: Node): string {
  const decl = findAll(roots, (n) => {
    const init = unwrapAwait(field(n, "init"));
    return n.type === "VariableDeclarator" && init?.start === call.start && init.end === call.end;
  })[0];
  return idName(field(decl, "id"));
}

function isShimPushOptions(ctx: Pick<Ctx, "src">, n: Node): boolean {
  if (n.type !== "ObjectExpression") return false;
  const props = nodesOf(n["properties"]);
  const valueOf = (key: string): Node | null => field(props.find((p) => idName(field(p, "key")) === key), "value");
  const args = valueOf("args");
  return /(?:^|\.)shimGit$/u.test(code(ctx, valueOf("bin")))
    && args?.type === "ArrayExpression" && nodesOf(args["elements"]).some((e) => e.type === "Literal" && e["value"] === "push");
}

/** root 里每一处替身 git push：直接调用（options 里 bin 是 shimGit、args 含 "push"），或调用含这种推送的顶层辅助函数。 */
function pushSites(ctx: Pick<Ctx, "src">, root: Node, weights: ReadonlyMap<string, number>): readonly PushSite[] {
  const sites: PushSite[] = [];
  walk(root, (n, path) => {
    const repeated = path.slice(1).some((p) => LOOP_TYPES.has(p.type) || isFn(p));
    const helperWeight = n.type === "CallExpression" ? (weights.get(idName(field(n, "callee"))) ?? 0) : 0;
    const enclosingCall = isShimPushOptions(ctx, n) ? path.findLast((p) => p.type === "CallExpression") : undefined;
    if (enclosingCall !== undefined) sites.push({ call: enclosingCall, weight: 1, repeated });
    if (helperWeight > 0) sites.push({ call: n, weight: helperWeight, repeated });
  });
  return sites;
}

function topLevelFns(program: Node): ReadonlyMap<string, Node> {
  const decls = nodesOf(program["body"]).map((s) => (s.type === "ExportNamedDeclaration" ? field(s, "declaration") : s));
  const named = decls.flatMap((d): readonly (readonly [string, Node | null])[] =>
    d?.type === "FunctionDeclaration"
      ? [[idName(field(d, "id")), d]]
      : nodesOf(d?.type === "VariableDeclaration" ? d["declarations"] : []).map((v) => [idName(field(v, "id")), field(v, "init")]),
  );
  return new Map(named.filter((e): e is readonly [string, Node] => isFn(e[1])));
}

function collectCases(ctx: Pick<Ctx, "program">): readonly TestCase[] {
  const out: TestCase[] = [];
  walk(ctx.program, (n, path) => {
    const chain = chainOf(n);
    if (!TEST_FNS.has(chain[0] ?? "")) return;
    const scope = path.filter((p) => SUITE_FNS.has(chainOf(p)[0] ?? "")).map((p) => titleOf(argsOf(p)[0])).join(" > ");
    const args = argsOf(n);
    out.push({ title: titleOf(args[0]), scope, chain, argCount: args.length, fn: args.find(isFn) ?? null });
  });
  return out;
}

let cachedCtx: Ctx | null = null;

function loadCtx(): Ctx {
  if (cachedCtx !== null) return cachedCtx;
  const src = readRepoFile(HOOKS_E2E_FILE);
  const parsed = parseSync(HOOKS_E2E_FILE, src, { lang: "ts" });
  const program: unknown = parsed.program;
  if (!isNode(program) || parsed.errors.length > 0) throw new Error(`${HOOKS_E2E_FILE} 解析失败`);
  const base = { src, program };
  const helpers = topLevelFns(program);
  const pushWeights = new Map([...helpers].map(([fnName, fn]): readonly [string, number] => {
    const sites = pushSites(base, fn, new Map());
    return [fnName, sites.some((s) => s.repeated) ? Number.POSITIVE_INFINITY : sites.length];
  }));
  const names = (initCode: string): ReadonlySet<string> =>
    new Set(namesBoundTo(base, initCode).map((d) => idName(field(d, "id"))));
  cachedCtx = { ...base, helpers, pushWeights, cases: collectCases(base), tokenNames: names("buildFakeGitHubToken()"), stripeNames: names("buildFakeStripeKey()") };
  return cachedCtx;
}

const issueCases = (ctx: Ctx): readonly TestCase[] =>
  ctx.cases.filter((c) => `${c.scope} ${c.title}`.includes(ISSUE_TAG));

function rootsOf(ctx: Ctx, c: TestCase): readonly Node[] {
  if (c.fn === null) return [];
  const helperNames = new Set(findAll([c.fn], (n) => n.type === "CallExpression").map((n) => idName(field(n, "callee"))));
  return [c.fn, ...[...ctx.helpers].filter(([fnName]) => helperNames.has(fnName)).map(([, fn]) => fn)];
}

const scenarioText = (ctx: Ctx, c: TestCase): string => rootsOf(ctx, c).map((r) => code(ctx, r)).join("\n");
const argShapes = (ctx: Ctx, call: Node): readonly string[] => argsOf(call).map((a) => shape(ctx, a));
const hasCommit = (ctx: Ctx, roots: readonly Node[], file: string | null, content: string, message?: string): boolean =>
  callsNamed(roots, "commitFile").some((c) => {
    const [f, body, msg] = argShapes(ctx, c);
    return (file === null || f === file) && body === content && (message === undefined || msg === message);
  });

function ignoreSetup(ctx: Ctx, roots: readonly Node[]): readonly string[] {
  const commit = callsNamed(roots, "commitFile").find((c) => argShapes(ctx, c).slice(0, 2).join("|") === "s.txt|token={TOKEN}\n");
  if (commit === undefined) return ["没有提交内容为 token=<假 GitHub 令牌> 的 s.txt"];
  const sha = declaredFor(roots, commit);
  const ignored = callsNamed(roots, "writeFile").some((c) =>
    /["'`]\.gitleaksignore["'`]/u.test(code(ctx, argsOf(c)[0])) && shape(ctx, argsOf(c)[1]) === `{${sha}}:s.txt:github-pat:1\n`);
  return ignored ? [] : [".gitleaksignore 没写成忽略这次提交里 s.txt 的 github-pat（<提交号>:s.txt:github-pat:1）"];
}

function warnSetup(ctx: Ctx, roots: readonly Node[]): readonly string[] {
  const problems: string[] = [];
  if (!hasCommit(ctx, roots, null, "token={TOKEN}\n")) problems.push("这条用例自己没有提交含假 GitHub 令牌的文件");
  const warn = callsNamed(roots, "createWarningGitDir")[0];
  const [dirArg, gitArg, textArg] = argsOf(warn);
  const wrapsRealGit = code(ctx, gitArg).endsWith("realGitPath") && shape(ctx, textArg) === "warning: simulated git stderr warning";
  if (!wrapsRealGit) problems.push("createWarningGitDir 没按原样包真 git 并写 warning: simulated git stderr warning");
  const text = roots.map((r) => code(ctx, r)).join("\n");
  const bin = warn === undefined ? "" : declaredFor(roots, warn);
  if (bin === "" || !text.includes(`ORCA_BOARD_REAL_GIT: ${bin}`)) problems.push("推送环境的 ORCA_BOARD_REAL_GIT 没指向会写 stderr 警告的 git");
  if (!new RegExp(String.raw`PATH: \[[^\]]*\b${code(ctx, dirArg)}\b`, "u").test(text)) problems.push("推送环境的 PATH 没带上警告 git 所在目录");
  return problems;
}

const SCENARIOS: readonly Scenario[] = [
  { label: "仓库含 .gitleaksignore", marker: /["'`]\.gitleaksignore["'`]/u, leaksRuleId: true, setup: ignoreSetup },
  { label: "git 往 stderr 写警告", marker: /\bcreateWarningGitDir\(/u, leaksRuleId: true, setup: warnSetup },
  {
    label: "密钥紧跟标点（punct.md）", marker: /["'`]punct\.md["'`]/u, leaksRuleId: false,
    setup: (ctx, roots) => (hasCommit(ctx, roots, "punct.md", "请检查 ({STRIPE}).\n") ? [] : ["没提交内容为「请检查 (<假 Stripe 密钥>).」的 punct.md"]),
  },
  {
    label: "提交说明含密钥", marker: /["'`]clean-body\.txt["'`]/u, leaksRuleId: false,
    setup: (ctx, roots) => (hasCommit(ctx, roots, "clean-body.txt", "文件本身干净\n", "提交说明误带 {STRIPE}.") ? [] : ["没提交内容干净、说明为「提交说明误带 <假 Stripe 密钥>.」的 clean-body.txt"]),
  },
];

function collectAssertions(ctx: Ctx, root: Node): readonly Assertion[] {
  return findAll([root], (n) => n.type === "CallExpression" && field(n, "callee")?.type === "MemberExpression").flatMap((n) => {
    const callee = field(n, "callee");
    const modifiers: string[] = [];
    let base = field(callee, "object");
    while (base?.type === "MemberExpression") {
      modifiers.push(idName(field(base, "property")));
      base = field(base, "object");
    }
    if (idName(field(base, "callee")) !== "expect") return [];
    return [{
      subject: code(ctx, argsOf(base)[0]), negated: modifiers.includes("not"), matcher: idName(field(callee, "property")),
      expected: argsOf(n).map((a) => shape(ctx, a)).join(", "), start: n.start,
    }];
  });
}

const casesWithScenario = (ctx: Ctx, sc: Scenario): readonly TestCase[] =>
  issueCases(ctx).filter((c) => sc.marker.test(scenarioText(ctx, c)));

function pushProblems(ctx: Ctx, c: TestCase): readonly string[] {
  const sites = c.fn === null ? [] : pushSites(ctx, c.fn, ctx.pushWeights);
  const total = sites.reduce((sum, s) => sum + s.weight, 0);
  const problems = total === 1 ? [] : [`「${c.title}」经替身 git push ${String(total)} 次，每条只许 1 次`];
  return sites.some((s) => s.repeated) ? [...problems, `「${c.title}」的替身 git push 写在循环或嵌套函数里`] : problems;
}

function assertionProblems(ctx: Ctx, c: TestCase, sc: Scenario, push: Node, fn: Node): readonly string[] {
  const result = declaredFor([fn], push);
  if (result === "") return [`「${sc.label}」：替身 git push 的结果没存进变量，没法核对退出码和 stderr`];
  const asserts = collectAssertions(ctx, fn);
  const has = (subject: string, negated: boolean, matcher: string, expected: string, after = 0): boolean =>
    asserts.some((a) => a.subject === subject && a.negated === negated && a.matcher === matcher && a.expected === expected && a.start > after);
  const stderrOk = sc.leaksRuleId ? has(`${result}.stderr`, false, "toContain", "github-pat") : has(`${result}.stderr`, true, "toContain", "{STRIPE}");
  const befores = namesBoundTo(ctx, REMOTE_REF, [fn]).filter((d) => d.end <= push.start).map((d) => idName(field(d, "id")));
  return [
    has(`${result}.code`, true, "toBe", "0") ? "" : `缺 expect(${result}.code).not.toBe(0)`,
    stderrOk ? "" : `缺 expect(${result}.stderr)${sc.leaksRuleId ? '.toContain("github-pat")' : ".not.toContain(<假 Stripe 密钥>)"}`,
    befores.some((b) => has(REMOTE_REF, false, "toBe", `{${b}}`, push.end)) ? "" : "缺「推前 const x = await fx.remoteRef()，推后 expect(await fx.remoteRef()).toBe(x)」",
  ].filter((p) => p !== "").map((p) => `「${c.title}」${p}`);
}

it("AC-1：#41 的 4 个场景各占一条独立的 it()，每条只含一个场景、只经替身 git push 一次", () => {
  const ctx = loadCtx();
  const cases = issueCases(ctx);
  const problems: string[] = [];
  if (cases.length !== SPLIT_CASE_COUNT) problems.push(`#41 用例现有 ${String(cases.length)} 条，应拆成 ${String(SPLIT_CASE_COUNT)} 条（每个场景一条）`);
  for (const c of cases) {
    const hits = SCENARIOS.filter((sc) => sc.marker.test(scenarioText(ctx, c)));
    if (hits.length !== 1) problems.push(`「${c.title}」含 ${String(hits.length)} 个场景（${hits.map((h) => h.label).join("、")}），每条只许 1 个`);
    problems.push(...pushProblems(ctx, c));
  }
  const missing = SCENARIOS.filter((sc) => casesWithScenario(ctx, sc).length === 0).map((sc) => sc.label);
  if (missing.length > 0) problems.push(`#41 用例里找不到场景：${missing.join("、")}`);
  if (new Set(cases.map((c) => c.title)).size !== cases.length) problems.push("#41 用例标题有重复");
  expect(problems).toEqual([]);
});

it("AC-1：用例之间不共用仓库状态：beforeEach 新建 createGitPushFixture()，afterEach 调 fx.cleanup()", () => {
  const ctx = loadCtx();
  const hookText = (hook: string): string => callsNamed([ctx.program], hook).map((n) => code(ctx, n)).join("\n");
  expect(hookText("beforeEach")).toMatch(/\bfx = await createGitPushFixture\(\)/u);
  expect(hookText("afterEach")).toMatch(/\bawait fx\.cleanup\(\)/u);
});

function scenarioProblems(ctx: Ctx, sc: Scenario): readonly string[] {
  const owners = casesWithScenario(ctx, sc);
  const owner = owners[0];
  if (owners.length !== 1 || owner?.fn === null || owner?.fn === undefined) {
    return [`场景出现在 ${String(owners.length)} 条 #41 用例里，应恰好 1 条`];
  }
  const sites = pushSites(ctx, owner.fn, ctx.pushWeights);
  const site = sites[0];
  if (sites.length !== 1 || site === undefined || site.weight !== 1 || site.repeated) {
    return [`场景所在用例「${owner.title}」里有 ${String(sites.length)} 处替身 git push，要拆成一条一推才能逐条核对断言`];
  }
  return [...sc.setup(ctx, rootsOf(ctx, owner)), ...assertionProblems(ctx, owner, sc, site.call, owner.fn)];
}

for (const sc of SCENARIOS) {
  it(`AC-2：「${sc.label}」这条用例的场景布置与原有断言完整保留`, () => {
    expect(scenarioProblems(loadCtx(), sc)).toEqual([]);
  });
}

it("AC-2：同文件其余 3 条用例标题不变、一条不少，总数不少于 3 + 4", () => {
  const titles = loadCtx().cases.map((c) => c.title);
  expect(KEPT_TITLES.filter((t) => !titles.includes(t))).toEqual([]);
  expect(titles.length).toBeGreaterThanOrEqual(KEPT_TITLES.length + SPLIT_CASE_COUNT);
});

it("AC-3：git-push.hooks.e2e.test.ts 里没有跳过、独跑、重跑或超时参数，it() 只带标题和函数两个参数", () => {
  const ctx = loadCtx();
  const isTestOrSuite = (chain: readonly string[]): boolean => TEST_FNS.has(chain[0] ?? "") || SUITE_FNS.has(chain[0] ?? "");
  const flagged = findAll([ctx.program], (n) => isTestOrSuite(chainOf(n)) && chainOf(n).slice(1).some((m) => FORBIDDEN_MODIFIERS.has(m)));
  expect(flagged.map((n) => code(ctx, field(n, "callee")))).toEqual([]);
  expect(ctx.cases.filter((c) => c.argCount !== 2).map((c) => c.title)).toEqual([]);
  expect(ctx.src).not.toMatch(/\bretry\b/u);
  expect(ctx.src).not.toMatch(/\btimeout\b/iu);
  expect(ctx.src).not.toMatch(/\bsetConfig\b/u);
});

it("AC-3：vitest 配置里 e2e 时限仍是 20s、retry 全是 0，没有新加 hookTimeout", () => {
  const config = readRepoFile("vitest.config.ts");
  const e2e = /name:\s*"e2e"[\s\S]*?testTimeout:\s*([\d_]+)/u.exec(config);
  expect(e2e, "vitest.config.ts 里找不到 e2e 项目的 testTimeout").not.toBeNull();
  expect(Number((e2e?.[1] ?? "NaN").replaceAll("_", ""))).toBeLessThanOrEqual(ORIGINAL_E2E_TIMEOUT_MS);
  const retries = [...config.matchAll(/\bretry:\s*([\d_]+)/gu)].map((m) => Number(m[1]));
  expect(retries.length).toBeGreaterThan(0);
  expect(retries.filter((r) => r !== 0)).toEqual([]);
  expect(config).not.toMatch(/\bhookTimeout\b/u);
});

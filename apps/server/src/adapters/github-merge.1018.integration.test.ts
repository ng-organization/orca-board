// #1018 验收测试（#1007 子单 2）：GitHub 合入与队列状态适配器。
// 起假 gh 子进程（所以是 integration）。只测外面看得到的行为：假 gh 收到的参数、返回值、
// 退避次数与注入的 sleep 收到的毫秒数、被踢出时的 failedChecks。
//
// 约定（工人照此实现）：
// - apps/server/src/adapters/github-merge.ts 导出 createGithubMergeAdapter({ ghCommand?, timeoutMs?, sleep? })，
//   sleep 形如 (ms: number) => Promise<void>。返回的适配器至少有：
//     inspectPullRequestMergeState(params)  经 `gh api graphql` 读 PR 与仓库合入状态，读不到按 params 退避重试；
//     executePullRequestMerge(params)       先读状态，再决定拒合 / 不动 / 入队 / 开自动合并 / 按策略合入。
//   params：{ remote: "github.com/<owner>/<repo>", pr: <号>, retryAttempts, retryBackoffSeconds,
//            expectedHeadCommit?, mergeMethod?: "rebase" | "squash" | "merge" }（另附 prNumber，与 pr 相同）。
//   retryAttempts 是总共读几次（含第一次）；读不到时返回 { ok: false, kind: "transient_unavailable", attempts, message }。
// - github-merge-rules.ts 或 github-merge.ts 导出 evaluateMergePollState（入参是 inspectPullRequestMergeState 的返回值）
//   与 extractFailedChecks。判定是 "merged" | "closed" | "waiting" | "ejected" | "unknown"：直接返回字符串，
//   或放在 verdict / outcome / kind / status / state / result 任一字段；被踢出时带 failedChecks: { name, conclusion, url? }[]
//   （结论大小写不限）。
// - 拒合结果在 verdict / outcome / kind / status / reason / result 任一字段写 "head_mismatch"。
// - 假 gh 只认 `gh api graphql`（回 GitHub GraphQL 原字段名、不带别名、不理 --jq）、`gh pr merge`、`gh pr checks`；
//   回包形状见 github-merge-fake-gh-test-fixture.ts 的 graphqlReply。
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  HEAD_SHA,
  MERGE_PR,
  MERGE_PR_URL,
  MERGE_REMOTE,
  MERGE_REPO_SLUG,
  STALE_SHA,
  checkRun,
  cleanupScriptedGh,
  graphqlReply,
  statusContext,
  writeScriptedGh,
  type PrStateFixture,
  type ScriptedGh,
  type ScriptedGhPlan,
  type ScriptedReply,
} from "./github-merge-fake-gh-test-fixture.ts";

afterEach(cleanupScriptedGh);

type LooseFn = (...args: unknown[]) => unknown;
const isFn = (value: unknown): value is LooseFn => typeof value === "function";
const FnSchema = z.custom<LooseFn>(isFn, { message: "不是函数" });
const ExportsSchema = z.object({
  createGithubMergeAdapter: FnSchema,
  evaluateMergePollState: FnSchema,
  extractFailedChecks: FnSchema,
});

async function loadExports(): Promise<z.infer<typeof ExportsSchema>> {
  const found: Record<string, unknown> = {};
  for (const modulePath of ["./github-merge-rules.ts", "./github-merge.ts"]) {
    const url = new URL(modulePath, import.meta.url);
    if (!existsSync(url)) continue;
    const mod: unknown = await import(url.href);
    if (typeof mod === "object" && mod !== null) Object.assign(found, mod);
  }
  const parsed = ExportsSchema.safeParse(found);
  if (parsed.success) return parsed.data;
  const missing = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
  throw new Error(`#1018 待实现：github-merge.ts / github-merge-rules.ts 缺导出 ${missing}`);
}

interface Kit {
  readonly gh: ScriptedGh;
  readonly sleeps: readonly number[];
  call(method: "inspectPullRequestMergeState" | "executePullRequestMerge", input: object): Promise<unknown>;
  evaluate(inspected: unknown): Promise<unknown>;
}

async function setup(plan: ScriptedGhPlan): Promise<Kit> {
  const exported = await loadExports();
  const gh = writeScriptedGh(plan);
  const sleeps: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    sleeps.push(ms);
    return Promise.resolve();
  };
  const adapter: unknown = await Promise.resolve(
    exported.createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep }),
  );
  if (typeof adapter !== "object" || adapter === null) throw new Error("createGithubMergeAdapter 没返回适配器对象");
  return {
    gh,
    sleeps,
    call: async (method, input) => {
      const fn: unknown = Reflect.get(adapter, method);
      if (!isFn(fn)) throw new Error(`#1018 待实现：适配器缺方法 ${method}`);
      const out: unknown = await Promise.resolve(Reflect.apply(fn, adapter, [input]));
      return out;
    },
    evaluate: async (inspected) => {
      const out: unknown = await Promise.resolve(exported.evaluateMergePollState(inspected));
      return out;
    },
  };
}

function params(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { remote: MERGE_REMOTE, pr: MERGE_PR, prNumber: MERGE_PR, retryAttempts: 3, retryBackoffSeconds: 1, ...extra };
}

const TAG_FIELDS = ["verdict", "outcome", "kind", "status", "state", "reason", "result"] as const;

function tagsOf(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return TAG_FIELDS.map((field) => fieldOf(value, field)).filter(
    (tag): tag is string => typeof tag === "string",
  );
}

function fieldOf(value: unknown, field: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined;
}

function hasFlagValue(argv: readonly string[], flag: string, value: string): boolean {
  const at = argv.indexOf(flag);
  return (at !== -1 && argv[at + 1] === value) || argv.includes(`${flag}=${value}`);
}

const STRATEGY_FLAGS: readonly string[] = ["--rebase", "--squash", "--merge", "-r", "-s", "-m"];

function onlyMergeCall(gh: ScriptedGh): readonly string[] {
  const calls = gh.mergeCalls();
  expect(calls, "应只调一次 gh pr merge").toHaveLength(1);
  const argv = calls[0] ?? [];
  const shown = argv.join(" ");
  expect(argv.includes(String(MERGE_PR)) || argv.includes(MERGE_PR_URL), `缺 <pr>：${shown}`).toBe(true);
  expect(hasFlagValue(argv, "-R", MERGE_REPO_SLUG), `缺 -R ${MERGE_REPO_SLUG}：${shown}`).toBe(true);
  expect(hasFlagValue(argv, "--match-head-commit", HEAD_SHA), `缺 --match-head-commit ${HEAD_SHA}：${shown}`).toBe(true);
  return argv;
}

const GREEN = [checkRun("unit", "SUCCESS"), statusContext("ci/license", "SUCCESS", "https://ci.example.test/license/7")];
const NOT_GREEN = {
  PENDING: [checkRun("unit", "SUCCESS"), checkRun("e2e", null)],
  EXPECTED: [checkRun("unit", "SUCCESS"), statusContext("ci/required-review", "EXPECTED", null)],
} as const;

function state(fixture: PrStateFixture): ScriptedGhPlan {
  return { graphql: [graphqlReply(fixture)] };
}

describe("#1018 标准1：要求合并队列的仓库（假 gh）", () => {
  it("标准1：检查全绿（SUCCESS）时只调一次 gh pr merge，带 <pr>、-R、--match-head-commit，不带 --auto 和合并策略旗标", async () => {
    const kit = await setup(state({ requiresMergeQueue: true, rollupState: "SUCCESS", checks: GREEN }));
    const result = await kit.call("executePullRequestMerge", params());
    expect(tagsOf(result)).not.toContain("head_mismatch");
    const argv = onlyMergeCall(kit.gh);
    expect(argv).not.toContain("--auto");
    expect(argv.filter((arg) => STRATEGY_FLAGS.includes(arg))).toEqual([]);
  });

  it.each(["PENDING", "EXPECTED"] as const)(
    "标准1：检查未绿（%s）时调 gh pr merge 带 --auto、-R、--match-head-commit",
    async (rollupState) => {
      const kit = await setup(state({ requiresMergeQueue: true, rollupState, checks: NOT_GREEN[rollupState] }));
      await kit.call("executePullRequestMerge", params({ expectedHeadCommit: HEAD_SHA }));
      expect(onlyMergeCall(kit.gh)).toContain("--auto");
    },
  );

  it.each([
    { label: "已在合并队列", fixture: { isInMergeQueue: true, rollupState: "PENDING", checks: NOT_GREEN.PENDING } },
    { label: "已开自动合并", fixture: { autoMergeEnabled: true, rollupState: "PENDING", checks: NOT_GREEN.PENDING } },
    { label: "已在合并队列且检查已绿", fixture: { isInMergeQueue: true, rollupState: "SUCCESS", checks: GREEN } },
  ] as const)("标准1：PR $label 时不重复调 gh pr merge", async ({ fixture }) => {
    const kit = await setup(state({ requiresMergeQueue: true, ...fixture }));
    const result = await kit.call("executePullRequestMerge", params({ expectedHeadCommit: HEAD_SHA }));
    expect(tagsOf(result)).not.toContain("head_mismatch");
    expect(kit.gh.graphqlCalls().length).toBeGreaterThanOrEqual(1);
    expect(kit.gh.mergeCalls()).toEqual([]);
  });
});

// GitHub mergePullRequest 在 expectedHeadOid（即 --match-head-commit）对不上时的真实报错原文。
const HEAD_MODIFIED: ScriptedReply = {
  exitCode: 1,
  stderr: "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)\n",
};

describe("#1018 标准2：PR 头变化拒合", () => {
  it.each([true, false])(
    "标准2：expectedHeadCommit 与当前 headRefOid 不同时直接返回 head_mismatch，不调 gh pr merge（要求合并队列=%s）",
    async (requiresMergeQueue) => {
      const kit = await setup(state({ requiresMergeQueue, rollupState: "SUCCESS", checks: GREEN }));
      const result = await kit.call(
        "executePullRequestMerge",
        params({ expectedHeadCommit: STALE_SHA, mergeMethod: "squash" }),
      );
      expect(tagsOf(result)).toContain("head_mismatch");
      expect(kit.gh.mergeCalls()).toEqual([]);
    },
  );

  it("标准2：gh pr merge 因头提交变化报错退出时返回 head_mismatch", async () => {
    const plan = state({ requiresMergeQueue: false, rollupState: "SUCCESS", checks: GREEN });
    const kit = await setup({ ...plan, merge: [HEAD_MODIFIED] });
    const result = await kit.call("executePullRequestMerge", params({ mergeMethod: "squash" }));
    onlyMergeCall(kit.gh);
    expect(tagsOf(result)).toContain("head_mismatch");
  });
});

describe("#1018 标准3：非合并队列仓库按指定策略合入", () => {
  it.each(["rebase", "squash", "merge"] as const)(
    "标准3：指定 %s 时传对应策略旗标、-R、--match-head-commit（检查全绿不加 --auto）",
    async (mergeMethod) => {
      const kit = await setup(state({ requiresMergeQueue: false, rollupState: "SUCCESS", checks: GREEN }));
      await kit.call("executePullRequestMerge", params({ mergeMethod }));
      const argv = onlyMergeCall(kit.gh);
      expect(argv.filter((arg) => STRATEGY_FLAGS.includes(arg))).toEqual([`--${mergeMethod}`]);
      expect(argv).not.toContain("--auto");
    },
  );

  it("标准3：检查未绿且仓库允许自动合并时加 --auto（仍带策略旗标、-R、--match-head-commit）", async () => {
    const kit = await setup(
      state({ requiresMergeQueue: false, autoMergeAllowed: true, rollupState: "PENDING", checks: NOT_GREEN.PENDING }),
    );
    await kit.call("executePullRequestMerge", params({ mergeMethod: "rebase" }));
    const argv = onlyMergeCall(kit.gh);
    expect(argv).toContain("--auto");
    expect(argv.filter((arg) => STRATEGY_FLAGS.includes(arg))).toEqual(["--rebase"]);
  });
});

const TRUNCATED_JSON: ScriptedReply = {
  exitCode: 0,
  stdout: `{"data":{"repository":{"allowRebaseMerge":true,"pullRequest":{"url":"https://github.com/acme`,
};

const UNREADABLE: Readonly<Record<string, ScriptedReply>> = {
  "HTML 报错页（gh 退出 1，stderr 为 invalid character '<'）": {
    exitCode: 1,
    stdout: "<html>502 Bad Gateway</html>",
    stderr: "invalid character '<' looking for beginning of value\n",
  },
  "HTML 报错页（gh 退出 0，stdout 是网页）": {
    exitCode: 0,
    stdout: "<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>\n",
  },
  "截断的非 JSON": TRUNCATED_JSON,
};

// 读到的话就是「真被踢出」：OPEN、不在队列、没开自动合并、有失败检查。
const EJECTED_FIXTURE: PrStateFixture = {
  rollupState: "FAILURE",
  checks: [
    checkRun("unit", "SUCCESS"),
    checkRun("lint", "FAILURE"),
    checkRun("e2e", "TIMED_OUT"),
    checkRun("deploy-approval", "ACTION_REQUIRED"),
    checkRun("build", "STARTUP_FAILURE"),
    checkRun("docs", "SKIPPED"),
    checkRun("style", "NEUTRAL"),
    statusContext("ci/license", "SUCCESS", "https://ci.example.test/license/7"),
    statusContext("ci/jenkins", "FAILURE", "https://ci.example.test/jenkins/7"),
    statusContext("ci/coverage", "ERROR", "https://ci.example.test/coverage/7"),
  ],
};

function expectGrowingBackoff(sleeps: readonly number[], allowedCounts: readonly number[], backoffSeconds: number): void {
  const shown = `sleep 收到：${JSON.stringify(sleeps)}`;
  expect(allowedCounts.includes(sleeps.length), shown).toBe(true);
  expect(sleeps[0] ?? 0, shown).toBeGreaterThanOrEqual(backoffSeconds * 1000);
  expect(sleeps.every((ms, at) => at === 0 || ms > (sleeps[at - 1] ?? Number.POSITIVE_INFINITY)), shown).toBe(true);
}

const UNREADABLE_CASES = Object.entries(UNREADABLE).map(([label, unreadable]) => ({ label, unreadable }));

describe.each(UNREADABLE_CASES)("#1018 标准4：连回 $label", ({ unreadable }) => {
  it("标准4：连续 5 次读不到时退避重试满 5 次返回 transient_unavailable，轮询判定 unknown 而非 ejected", async () => {
    const kit = await setup({ graphql: [unreadable, unreadable, unreadable, unreadable, unreadable, graphqlReply(EJECTED_FIXTURE)] });
    const inspected = await kit.call("inspectPullRequestMergeState", params({ retryAttempts: 5, retryBackoffSeconds: 2 }));
    expect(inspected).toMatchObject({ ok: false, kind: "transient_unavailable", attempts: 5 });
    expect(typeof fieldOf(inspected, "message")).toBe("string");
    expect(kit.gh.graphqlCalls()).toHaveLength(5);
    expectGrowingBackoff(kit.sleeps, [4, 5], 2);
    const verdict = tagsOf(await kit.evaluate(inspected));
    expect(verdict).toContain("unknown");
    expect(verdict).not.toContain("ejected");
  });

  it("标准4：前 2 次读不到、第 3 次回正常 JSON 时恢复成功读取", async () => {
    const kit = await setup({ graphql: [unreadable, unreadable, graphqlReply({ rollupState: "SUCCESS", checks: GREEN })] });
    const inspected = await kit.call("inspectPullRequestMergeState", params({ retryAttempts: 5, retryBackoffSeconds: 2 }));
    expect(inspected).toMatchObject({ ok: true });
    expect(JSON.stringify(inspected)).toContain(HEAD_SHA);
    expect(kit.gh.graphqlCalls()).toHaveLength(3);
    expectGrowingBackoff(kit.sleeps, [2], 2);
  });
});

const FailedChecksSchema = z.looseObject({
  failedChecks: z.array(z.looseObject({ name: z.string(), conclusion: z.string(), url: z.string().nullish() })),
});

describe("#1018 标准5：真被踢出带失败检查名称和链接", () => {
  it("标准5：OPEN、isInMergeQueue=false、autoMergeRequest=null 时判 ejected，failedChecks 准确列出失败的 CheckRun / StatusContext", async () => {
    const kit = await setup(state(EJECTED_FIXTURE));
    const inspected = await kit.call("inspectPullRequestMergeState", params({ retryAttempts: 1 }));
    const verdict = await kit.evaluate(inspected);
    expect(tagsOf(verdict)).toContain("ejected");
    const failed = FailedChecksSchema.parse(verdict)
      .failedChecks.map((check) => ({ name: check.name, conclusion: check.conclusion.toUpperCase(), url: check.url ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const job = (name: string): string => `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/${name}`;
    expect(failed).toEqual([
      { name: "build", conclusion: "STARTUP_FAILURE", url: job("build") },
      { name: "ci/coverage", conclusion: "ERROR", url: "https://ci.example.test/coverage/7" },
      { name: "ci/jenkins", conclusion: "FAILURE", url: "https://ci.example.test/jenkins/7" },
      { name: "deploy-approval", conclusion: "ACTION_REQUIRED", url: job("deploy-approval") },
      { name: "e2e", conclusion: "TIMED_OUT", url: job("e2e") },
      { name: "lint", conclusion: "FAILURE", url: job("lint") },
    ]);
  });
});

describe("#1018 标准6：快速稳定", () => {
  it("标准6：退避只经注入的 sleep、不真实等待（每次退避按 600 秒算，连败也立刻返回）", async () => {
    const kit = await setup({ graphql: [TRUNCATED_JSON] });
    const startedAt = Date.now();
    const inspected = await kit.call("inspectPullRequestMergeState", params({ retryAttempts: 3, retryBackoffSeconds: 600 }));
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(inspected).toMatchObject({ ok: false, kind: "transient_unavailable", attempts: 3 });
    expectGrowingBackoff(kit.sleeps, [2, 3], 600);
  });
});

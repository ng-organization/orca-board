// #553（功能工单 #512）验收测试：覆盖标准 1（做法乙：启动时由调用方传入读 GitHub 的超时，不新增配置文件项）。
//
// 约定的启动选项入口（照 apps/server/src/index.ts 现有 StartServerOptions 的命名习惯起，工人照这个名字接）：
//   StartServerOptions.githubCliTimeoutMs?: number  （单位毫秒，对齐 createGithubCliAdapter 与 DEFAULT_GITHUB_CLI_TIMEOUT_MS）
//   - 不设或为 undefined 时：沿用默认 15 秒（15_000 ms）。
//   - 传入正数毫秒值时：后台读 GitHub（gh）按该超时时间生效。
//
// 标准 2（issues-api.timeout.e2e.test.ts 单跑不超过 5 秒）、标准 3（其余用到 gh 超时的测试照旧过、条数不减）、
// 标准 4（pnpm run check 全过、CI 全绿）由判单时亲手量与核对，不在此写成测试。
import { expect, it } from "vitest";
import { EXPECTED_ERROR, errorShape, leaves } from "./issues-api-answer-test-fixture.ts";
import { openIssue, type FakeGhData } from "./issues-api-gh-test-fixture.ts";
import { callIssues, withIssuesEnv, type IssuesEnvOptions } from "./issues-api-test-fixture.ts";

type ExtraStartOptions = NonNullable<IssuesEnvOptions["startOptions"]>;

const SHORT_TIMEOUT_MS = 300;
const LONG_TIMEOUT_MS = 3_000;
const MODERATE_GH_DELAY_MS = 500;
const SLOW_GH_DELAY_MS = 2_000;
const FAST_TIMEOUT_CEILING_MS = 4_000;

interface EndpointsRun {
  readonly list: Awaited<ReturnType<typeof callIssues>>;
  readonly get: Awaited<ReturnType<typeof callIssues>>;
  readonly elapsedMs: number;
}

function withGithubCliTimeoutMs(githubCliTimeoutMs: number, base: ExtraStartOptions = {}): ExtraStartOptions {
  const merged = { ...base, githubCliTimeoutMs };
  return merged;
}

async function runBothEndpoints(
  data: FakeGhData,
  githubCliTimeoutMs?: number,
): Promise<EndpointsRun> {
  const runs: EndpointsRun[] = [];
  await withIssuesEnv(
    {
      members: [],
      data,
      ...(githubCliTimeoutMs !== undefined ? { startOptions: withGithubCliTimeoutMs(githubCliTimeoutMs) } : {}),
    },
    async ({ server, projectIds }) => {
      const startedAt = Date.now();
      const [list, get] = await Promise.all([
        callIssues(server, "list", { projectId: projectIds.repo }),
        callIssues(server, "get", { projectId: projectIds.repo, number: 4 }),
      ]);
      runs.push({ list, get, elapsedMs: Date.now() - startedAt });
    },
  );
  const first = runs[0];
  if (first === undefined) throw new Error("withIssuesEnv body did not produce a result");
  return first;
}

it("#553 第 1 条 调用方传入短超时（githubCliTimeoutMs），假 gh 一直不回话时按短超时报 timeout 且远快于默认 15 秒", async () => {
  const { list, get, elapsedMs } = await runBothEndpoints(
    { mode: "timeout", issues: [openIssue(4)], prs: [] },
    SHORT_TIMEOUT_MS,
  );
  expect(errorShape(list, "timeout")).toEqual(EXPECTED_ERROR);
  expect(errorShape(get, "timeout")).toEqual(EXPECTED_ERROR);
  expect(elapsedMs).toBeLessThan(FAST_TIMEOUT_CEILING_MS);
});

it("#553 第 1 条 调用方传入短超时（githubCliTimeoutMs），慢 gh（延迟 2 秒）在回话前即按短超时报 timeout", async () => {
  const { list, get, elapsedMs } = await runBothEndpoints(
    { mode: "ok", delayMs: SLOW_GH_DELAY_MS, issues: [openIssue(4)], prs: [] },
    SHORT_TIMEOUT_MS,
  );
  expect(errorShape(list, "timeout")).toEqual(EXPECTED_ERROR);
  expect(errorShape(get, "timeout")).toEqual(EXPECTED_ERROR);
  expect(elapsedMs).toBeLessThan(FAST_TIMEOUT_CEILING_MS);
});

it("#553 第 1 条 调用方传入较长超时（githubCliTimeoutMs），慢 gh（延迟 0.5 秒）在时限内正常返回", async () => {
  const { list, get } = await runBothEndpoints(
    { mode: "ok", delayMs: MODERATE_GH_DELAY_MS, issues: [openIssue(4)], prs: [] },
    LONG_TIMEOUT_MS,
  );
  expect(list.status, list.text.slice(0, 400)).toBe(200);
  expect(get.status, get.text.slice(0, 400)).toBe(200);
  expect(leaves(list.json)).toContain(4);
  expect(leaves(get.json)).toContain(4);
});

it("#553 第 1 条 不设 githubCliTimeoutMs 时沿用默认 15 秒，慢 gh（延迟 2 秒）不会按短超时掐断而是正常返回", async () => {
  const { list, get } = await runBothEndpoints(
    { mode: "ok", delayMs: SLOW_GH_DELAY_MS, issues: [openIssue(4)], prs: [] },
  );
  expect(list.status, list.text.slice(0, 400)).toBe(200);
  expect(get.status, get.text.slice(0, 400)).toBe(200);
  expect(leaves(list.json)).toContain(4);
  expect(leaves(get.json)).toContain(4);
});

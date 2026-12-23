// #1256 第 1 件：合进主干那一遍不再跑检查和测试，只留装依赖和浏览器的缓存（别的分支只能取自己和主干的缓存）。
// 按「每种触发跑哪些任务」的表（tools/testing/fixtures/ci-workflow-plan.e2e-helper.ts）逐格核，只读真仓库的 .github/workflows/ci.yml。
// 约定：
//   - 存缓存的任务叫 warm-cache，直接写在 ci.yml 的 steps 里，只在 push(main) 跑，并列进 check 的 needs。
//   - 依赖用 actions/setup-node 的 pnpm 缓存存，参数和 test-e2e 里那步一样，并真的跑 pnpm install --frozen-lockfile。
//   - 浏览器用 actions/cache（或 actions/cache/save）存，path、key 和装浏览器的命令跟 test-e2e 里的一字不差，机器也用同一种，
//     不然存下的缓存别的分支取不到。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SCENARIOS, loadCi, needsOf, type CiStep } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { checkJobIds, runGate, simulateWorkflow, type NeedResult } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { callsOf, scriptsOf, vitestRunsOf } from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";

const WARM_JOB = "warm-cache";
const SETUP_NODE_RE = /^actions\/setup-node@/u;
const BROWSER_CACHE_RE = /^actions\/cache(?:\/save)?@/u;
const BROWSER_INSTALL_RE = /install-chromium-headless-shell\.sh/u;

const CacheSetupSchema = z.object({
  runsOn: z.string(),
  pnpmCache: z.looseObject({ cache: z.literal("pnpm") }),
  browserPath: z.string(),
  browserKey: z.string(),
  browserInstall: z.string(),
});

const ci = loadCi();

function findStep(jobId: string, matches: (step: CiStep) => boolean): CiStep | undefined {
  return ci.jobs[jobId]?.steps.find(matches);
}

/** 决定「存的缓存别处取不取得到」的几样：机器、pnpm 缓存的参数、浏览器缓存的位置和键、往那个位置装浏览器的命令。 */
function cacheSetup(jobId: string): Readonly<Record<string, unknown>> {
  const browser = findStep(jobId, (s) => BROWSER_CACHE_RE.test(s.uses ?? ""));
  return {
    runsOn: ci.jobs[jobId]?.["runs-on"],
    pnpmCache: findStep(jobId, (s) => SETUP_NODE_RE.test(s.uses ?? ""))?.with,
    browserPath: browser?.with?.["path"],
    browserKey: browser?.with?.["key"],
    browserInstall: findStep(jobId, (s) => BROWSER_INSTALL_RE.test(s.run ?? ""))?.run?.trim(),
  };
}

describe("#1256 第 1 件：合进主干只留缓存", () => {
  it("表「合进主干」一行：只有 warm-cache 跑，其余任务全部跳过；别的触发下 warm-cache 跳过", () => {
    const active = SCENARIOS.map((scenario) => {
      const jobs = new Set(simulateWorkflow(ci, scenario).filter((run) => run.active).map((run) => run.jobId));
      return [scenario, scenario === "push-main" ? [...jobs] : jobs.has(WARM_JOB)] as const;
    });
    expect(Object.fromEntries(active)).toEqual({
      "push-main": [WARM_JOB],
      "pr-normal": false,
      "pr-check-adjustment": false,
      "merge-group": false,
    });
  });

  it("缓存没跟着没了：warm-cache 存的依赖和浏览器缓存，跟 test-e2e 取的是同一份", () => {
    expect(cacheSetup(WARM_JOB)).toEqual(CacheSetupSchema.parse(cacheSetup("test-e2e")));
  });

  it("warm-cache 真的装依赖和浏览器，每步失败都算失败，不顺带跑检查或测试", () => {
    const run = simulateWorkflow(ci, "push-main").find((r) => r.jobId === WARM_JOB);
    if (run === undefined) throw new Error(`ci.yml 里没有任务 ${WARM_JOB}`);
    const calls = callsOf(run, true);
    const steps = ci.jobs[WARM_JOB]?.steps ?? [];
    const isCacheStep = (s: CiStep | undefined): boolean =>
      SETUP_NODE_RE.test(s?.uses ?? "") || BROWSER_CACHE_RE.test(s?.uses ?? "") || BROWSER_INSTALL_RE.test(s?.run ?? "");
    expect({
      tolerated: run.continueOnError || run.steps.some((s) => s.continueOnError),
      failed: run.steps.filter((s) => s.active && s.exitCode !== 0).map((s) => s.name),
      skippedCacheSteps: run.steps.filter((s) => isCacheStep(steps[s.index]) && !s.active).map((s) => s.name),
      installs: calls.some(({ call }) => call[0] === "pnpm" && call[1] === "install" && call.includes("--frozen-lockfile")),
      checksOrTests: calls.filter((c) => scriptsOf(c).length > 0 || vitestRunsOf(c).length > 0).map((c) => c.call.join(" ")),
    }).toEqual({ tolerated: false, failed: [], skippedCacheSteps: [], installs: true, checksOrTests: [] });
  });

  it("合进主干时 check 的判法：warm-cache 成功、其余都跳过才绿；warm-cache 失败、被取消、被跳过都判红", () => {
    const upstream = needsOf(ci.jobs[checkJobIds(ci)[0] ?? ""]);
    expect(upstream).toContain(WARM_JOB);
    const verdict = (warm: NeedResult): string => {
      const results = Object.fromEntries(upstream.map((id): [string, NeedResult] => [id, id === WARM_JOB ? warm : "skipped"]));
      const gate = runGate(ci, "push-main", results);
      if (!gate.ran) return "没跑";
      return gate.red ? "红" : "绿";
    };
    expect({ success: verdict("success"), failure: verdict("failure"), cancelled: verdict("cancelled"), skipped: verdict("skipped") }).toEqual({
      success: "绿",
      failure: "红",
      cancelled: "红",
      skipped: "红",
    });
  });
});

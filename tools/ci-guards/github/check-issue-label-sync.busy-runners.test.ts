/**
 * 标签变动以后重跑检查：检查机排满、刚推新提交、重跑被拒、两条流程相撞时的行为。
 *
 * 约定接口（实现照此写）：
 * 1. `syncIssueLabelChangeToOpenPrs` 多收 `labelChangedAt`（ISO 时间）；命令行多收 `--changed-at`，
 *    工作流传 `github.event.issue.updated_at`。缺了、为空或不是时间就报错退出，不取消也不重跑。
 * 2. 某一遍的 `run_started_at` 晚于 `labelChangedAt` 就不碰（不取消、不重跑），算成功；
 *    相等或读不到开始时间，按早于处理。等结束的途中变成「晚于」的也一样。
 * 3. 先发 `/cancel`；过一段还没结束，发 `/force-cancel`；结束以后才 `/rerun`。
 *    等待期间 PR 换了新提交的，旧提交那遍不再重跑，也不留言。
 * 4. 没能重跑成：在那个 PR 上留言（`POST /issues/{PR号}/comments`），写明 run 号、已被取消、
 *    `gh run rerun <run 号>`，并返回 `ok: false`。留言也失败时，`errors` 里两件都写，
 *    各自带上 GitHub 返回的原因（跟现有的 `HTTP <状态码>（<message>）` 一致）。
 * 重跑被拒以后再查一次：那遍已经晚于标签变动重新跑起来的，算成功。
 *
 * 只看假 GitHub 收到的请求和最后的状态；等多少秒、内部函数叫什么、留言逐字怎么写都不限。
 * 时间只走 `waitOptions` 的 `now` 和 `sleep`。
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { syncIssueLabelChangeToOpenPrs } from "./check-issue-label-sync.ts";
import {
  COMMENT_REFUSED,
  FakeGitHub,
  ISSUE,
  LABEL_AT_MS,
  PR,
  RERUN_REFUSED,
  WORKFLOWS,
  iso,
  makeRun,
  type FakeRun,
} from "./fake-github-actions-test-fixture.ts";

const NEW_HEAD = "bbbbbbb2";

function sync(
  github: FakeGitHub,
  overrides: { readonly labelName?: string; readonly labelChangedAt?: string } = {},
): ReturnType<typeof syncIssueLabelChangeToOpenPrs> {
  const params = {
    client: {
      repo: { owner: "ng-technology-llc", repo: "orca-board" },
      token: "test-token",
      fetchImpl: github.fetchImpl,
    },
    issueNumber: ISSUE,
    labelName: "check-adjustment",
    labelChangedAt: iso(LABEL_AT_MS),
    waitOptions: { now: github.now, sleep: github.sleep },
    ...overrides,
  };
  return syncIssueLabelChangeToOpenPrs(params);
}

/** 这一遍在标签变动以后重新跑起来了，而且只重跑了一次。 */
function expectRestartedAfterLabel(run: FakeRun): void {
  expect(run).toMatchObject({ status: "in_progress", attempt: 2 });
  expect(run.startedAtMs).toBeGreaterThan(LABEL_AT_MS);
}

function expectOneHelpfulComment(github: FakeGitHub, run: FakeRun): void {
  expect(github.comments).toHaveLength(1);
  expect(github.comments[0]?.target).toBe(PR);
  expect(github.comments[0]?.body).toContain("取消");
  expect(github.comments[0]?.body).toContain(`gh run rerun ${String(run.id)}`);
}

async function runCli(github: FakeGitHub, extraArgs: readonly string[]): Promise<string> {
  let output = "";
  const capture = (chunk: string | Uint8Array): boolean => {
    output += String(chunk);
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(capture);
  vi.spyOn(process.stderr, "write").mockImplementation(capture);
  vi.stubGlobal("fetch", github.fetchImpl);
  vi.stubEnv("GITHUB_REPOSITORY", "ng-technology-llc/orca-board");
  vi.stubEnv("GITHUB_TOKEN", "test-token");
  const entry = fileURLToPath(new URL("./check-issue-label-sync.ts", import.meta.url));
  process.argv = ["node", entry, "--issue", String(ISSUE), "--label", "bug", ...extraArgs];
  vi.resetModules();
  await import("./check-issue-label-sync.ts");
  await vi.waitFor(() => {
    expect(output).not.toBe("");
  });
  return output;
}

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(WORKFLOWS)("取消以后一直不结束：%s 强制取消、结束以后照新标签重跑", async (workflow) => {
  const run = makeRun({ id: 1001, workflow, endsAfterMs: { cancel: null, force: 3_000 } });
  const github = new FakeGitHub(run);

  const outcome = await sync(github);

  expect(outcome.errors).toEqual([]);
  expect(outcome.ok).toBe(true);
  expectRestartedAfterLabel(run);
  const actions = github.actionsOn(run);
  expect(actions[0]).toBe("cancel");
  expect(actions).toContain("force-cancel");
  expect(actions.filter((action) => action === "rerun")).toHaveLength(1);
  expect(github.comments).toEqual([]);
});

it.each([
  { fresh: "ci.yml", stale: "pr-policy-guard.yml" },
  { fresh: "pr-policy-guard.yml", stale: "ci.yml" },
] as const)("标签之后才开始的：不碰 $fresh，早于标签的 $stale 照样重跑", async ({ fresh, stale }) => {
  const superseded = makeRun({ id: 1001, workflow: fresh, status: "completed" });
  const early = makeRun({ id: 1002, workflow: stale });
  const late = makeRun({ id: 1003, workflow: fresh, startedAtMs: LABEL_AT_MS + 9_000 });
  const github = new FakeGitHub(superseded, early, late);

  const outcome = await sync(github);

  expect(outcome.ok).toBe(true);
  expect(github.actionsOn(late)).toEqual([]);
  expect(github.actionsOn(superseded)).toEqual([]);
  expect(late).toMatchObject({ status: "in_progress", attempt: 1 });
  expectRestartedAfterLabel(early);
  expect(github.comments).toEqual([]);
});

it.each([
  { name: "跟标签同一秒", startedAtMs: LABEL_AT_MS },
  { name: "读不到开始时间", startedAtMs: null },
])("开始时间$name 的按早于标签处理，照样重跑", async ({ startedAtMs }) => {
  const run = makeRun({ id: 1001, workflow: "ci.yml", startedAtMs });
  const outcome = await sync(new FakeGitHub(run));
  expect(outcome.ok).toBe(true);
  expectRestartedAfterLabel(run);
});

it.each(WORKFLOWS)("重跑请求被拒：%s 在 PR 上留言说清怎么重跑，不算成功", async (workflow) => {
  const run = makeRun({ id: 1001, workflow });
  const github = new FakeGitHub(run);
  github.refuseRerun = true;

  const outcome = await sync(github);

  expect(outcome.ok).toBe(false);
  expect(github.actionsOn(run)).toContain("rerun");
  expectOneHelpfulComment(github, run);
});

it("没能重跑成：强制取消以后仍不结束的，也在 PR 上留言，不算成功", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml", endsAfterMs: { cancel: null, force: null } });
  const github = new FakeGitHub(run);

  const outcome = await sync(github);

  expect(outcome.ok).toBe(false);
  expect(github.actionsOn(run)).toContain("force-cancel");
  expectOneHelpfulComment(github, run);
});

it("没能重跑成、留言也失败：错误里两件都写到", async () => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml" }));
  github.refuseRerun = true;
  github.refuseComment = true;

  const outcome = await sync(github);

  expect(outcome.ok).toBe(false);
  const errors = outcome.errors.join("\n");
  expect(errors).toContain("1001");
  expect(errors).toContain(RERUN_REFUSED);
  expect(errors).toContain(COMMENT_REFUSED);
});

it.each(WORKFLOWS)("等结束的时候又推了新提交：旧提交的 %s 不再重跑，新提交那遍不受影响", async (workflow) => {
  const old = makeRun({ id: 1001, workflow, endsAfterMs: { cancel: 8_000, force: 8_000 } });
  const github = new FakeGitHub(old);
  github.onRequest.cancel = (): void => {
    github.after(1_000, () => {
      github.push(NEW_HEAD);
    });
  };

  const outcome = await sync(github);

  expect(outcome.errors).toEqual([]);
  expect(outcome.ok).toBe(true);
  expect(github.actionsOn(old)).not.toContain("rerun");
  const pushed = github.runs.filter((run) => run.sha === NEW_HEAD);
  expect(pushed.map((run) => [run.status, run.attempt])).toEqual([
    ["in_progress", 1],
    ["in_progress", 1],
  ]);
  expect(pushed.flatMap((run) => github.actionsOn(run))).toEqual([]);
  expect(github.comments).toEqual([]);
});

it.each(["发重跑请求的当口", "等结束的途中"])(
  "连着加减两次标签：另一条流程在%s已经重跑起来的，算成功",
  async (moment) => {
    const run = makeRun({ id: 1001, workflow: "ci.yml" });
    const github = new FakeGitHub(run);
    const otherFlowRestarts = (): void => {
      if (run.status === "completed") github.restart(run);
    };
    if (moment === "发重跑请求的当口") {
      github.onRequest.rerun = otherFlowRestarts;
    } else {
      github.onRequest.cancel = (): void => {
        github.after(3_001, otherFlowRestarts);
      };
    }

    const outcome = await sync(github);

    expect(outcome.errors).toEqual([]);
    expect(outcome.ok).toBe(true);
    expectRestartedAfterLabel(run);
    expect(github.actionsOn(run)).not.toContain("force-cancel");
    expect(github.comments).toEqual([]);
  },
);

it("不忙的时候照旧：在途的取消一次再重跑一次，已结束的直接重跑，无关标签什么都不做", async () => {
  const running = makeRun({ id: 1001, workflow: "ci.yml" });
  const done = makeRun({ id: 1002, workflow: "pr-policy-guard.yml", status: "completed" });
  const github = new FakeGitHub(running, done);

  expect((await sync(github, { labelName: "documentation" })).ok).toBe(true);
  expect(github.requests).toEqual([]);

  expect((await sync(github)).ok).toBe(true);
  expect(github.actionsOn(running)).toEqual(["cancel", "rerun"]);
  expect(github.actionsOn(done)).toEqual(["rerun"]);
  expectRestartedAfterLabel(running);
  expectRestartedAfterLabel(done);
  expect(github.comments).toEqual([]);
});

it.each(["", "昨天"])("标签变动时间是「%s」时报错，不取消也不重跑", async (labelChangedAt) => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml" }));
  await expect(sync(github, { labelChangedAt })).rejects.toThrow();
  expect(github.requests).toEqual([]);
});

it.each([
  { name: "缺了", args: [] },
  { name: "为空", args: ["--changed-at", ""] },
  { name: "不是时间", args: ["--changed-at", "昨天"] },
])("命令行 --changed-at $name 时报错退出，不取消也不重跑", async ({ args }) => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml", status: "completed" }));
  const output = await runCli(github, args);
  expect(github.requests).toEqual([]);
  expect(process.exitCode).toBe(1);
  expect(output).toContain("changed-at");
});

it("命令行 --changed-at 真的用来判断：晚于它开始的那遍不碰", async () => {
  const late = makeRun({ id: 1001, workflow: "ci.yml", startedAtMs: LABEL_AT_MS + 9_000, status: "completed" });
  const github = new FakeGitHub(late);
  await runCli(github, ["--changed-at", iso(LABEL_AT_MS)]);
  expect(github.requests).toEqual([]);
  expect(process.exitCode).toBe(originalExitCode);
});

it("工作流把工单的变动时间传给 --changed-at，并且有权在 PR 上留言", async () => {
  const PermissionsSchema = z.record(z.string(), z.string());
  const WorkflowSchema = z.object({
    permissions: PermissionsSchema,
    jobs: z.object({
      "sync-label": z.object({
        permissions: PermissionsSchema.optional(),
        steps: z.array(
          z.object({ run: z.string().optional(), env: z.record(z.string(), z.string()).optional() }),
        ),
      }),
    }),
  });
  const file = new URL("../../../.github/workflows/sync-issue-label-ci.yml", import.meta.url);
  const workflow = WorkflowSchema.parse(parseYaml(await readFile(file, "utf8")));
  const job = workflow.jobs["sync-label"];
  const step = job.steps.find((item) => (item.run ?? "").includes("check-issue-label-sync.ts"));

  const envName = /--changed-at[ =]"\$\{?(\w+)\}?"/u.exec(step?.run ?? "")?.[1] ?? "";
  expect(step?.env?.[envName]).toMatch(/^\$\{\{\s*github\.event\.issue\.updated_at\s*\}\}$/u);
  const permissions = job.permissions ?? workflow.permissions;
  expect([permissions["issues"], permissions["pull-requests"]]).toContain("write");
});

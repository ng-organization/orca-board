/** 标签变动以后重跑检查：等的时候别人也推了提交、改了正文或重跑过，不能互相挤掉。 */
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  FakeGitHub,
  PR,
  WORKFLOWS,
  makeRun,
  type FakeRun,
} from "./fake-github-actions-test-fixture.ts";
import { serverError, sync, type Intercept } from "./label-sync-test-fixture.ts";

const MINUTE_MS = 60_000;

/** 跟真 GitHub 一样：被同一个 PR 的重跑挤掉的那遍，过一阵才显示已取消。 */
class SlowlyCancellingGitHub extends FakeGitHub {
  displacedEndsAfterMs = 20_000;

  override restart(run: FakeRun): void {
    const displaced = this.runs.filter(
      (other) =>
        run.workflow === "ci.yml" &&
        other !== run &&
        other.workflow === run.workflow &&
        other.status === "in_progress",
    );
    super.restart(run);
    for (const other of displaced) {
      Object.assign(other, { status: "in_progress", conclusion: null });
      const { attempt } = other;
      this.after(this.displacedEndsAfterMs, () => {
        if (other.attempt === attempt) {
          Object.assign(other, { status: "completed", conclusion: "cancelled" });
        }
      });
    }
  }
}

it.each([1, 2])("第 %i 次重跑被拒的当口推了新提交：旧提交没跑成也不留言，不算失败", async (nth) => {
  const run = makeRun({ id: 1001, workflow: "ci.yml" });
  const github = new FakeGitHub(run);
  github.refuseRerun = true;
  github.onRequest.rerun = (): void => {
    if (github.actionsOn(run).filter((action) => action === "rerun").length === nth) {
      github.push("bbbbbbb2");
    }
  };

  const outcome = await sync(github);

  expect(github.actionsOn(run)).toContain("rerun");
  expect(outcome.errors).toEqual([]);
  expect(github.comments).toEqual([]);
});

it.each(["cancel", "force-cancel"] as const)(
  "%s 打在另一条流程刚重跑起来的那次上：发现它被取消了，再重跑一次",
  async (action) => {
    const cancelEndsAfterMs = action === "cancel" ? 3_000 : null;
    const run = makeRun({
      id: 1001,
      workflow: "ci.yml",
      endsAfterMs: { cancel: cancelEndsAfterMs, force: 3_000 },
    });
    const github = new FakeGitHub(run);
    github.onRequest[action] = (): void => {
      if (run.attempt > 1) return;
      github.nowMs += 1_000;
      github.restart(run);
    };

    const outcome = await sync(github);
    await github.sleep(MINUTE_MS);

    expect(outcome.errors).toEqual([]);
    expect(run).toMatchObject({ status: "in_progress", attempt: 3 });
    expect(github.comments).toEqual([]);
  },
);

it.each(WORKFLOWS)("等的时候改了 PR 正文、%s 新起了一遍：不碰旧的，新的不被挤掉", async (workflow) => {
  const old = makeRun({ id: 1001, workflow, endsAfterMs: { cancel: 8_000, force: 8_000 } });
  const github = new FakeGitHub(old);
  github.onRequest.cancel = (): void => {
    github.after(1_000, () => {
      github.runs.push(makeRun({ id: 2002, workflow, startedAtMs: github.now() }));
    });
  };

  const outcome = await sync(github);

  expect(outcome.errors).toEqual([]);
  expect(github.actionsOn(old)).toEqual(["cancel"]);
  expect(github.runs.at(-1)).toMatchObject({ id: 2002, status: "in_progress", attempt: 1 });
});

it("重跑被接受的当口推了新提交、新提交那遍被挤掉：收尾时补一次重跑", async () => {
  const github = new FakeGitHub(makeRun({ id: 1001, workflow: "ci.yml", status: "completed" }));
  github.onRequest.rerun = (): void => {
    if (github.headSha !== "bbbbbbb2") github.push("bbbbbbb2");
  };

  const outcome = await sync(github);

  expect(outcome.errors).toEqual([]);
  const pushedCi = github.runs.find((run) => run.id === 9001);
  expect(pushedCi).toMatchObject({ status: "in_progress", attempt: 2 });
  expect(github.comments).toEqual([]);
});

it("收尾只补一次：每次重跑起来都马上被取消的，不反复试", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml", status: "completed" });
  const github = new FakeGitHub(run);
  const intercept: Intercept = (method, path) => {
    if (method === "GET" && path === "/actions/runs" && run.attempt > 1) {
      Object.assign(run, { status: "completed", conclusion: "cancelled" });
    }
    return null;
  };

  await sync(github, { intercept });

  expect(github.actionsOn(run)).toEqual(["rerun", "rerun"]);
});

it("工作流：同一张工单一次只跑一条、不掐正在跑的，无关标签不占这个组", async () => {
  const file = new URL("../../../.github/workflows/sync-issue-label-ci.yml", import.meta.url);
  const ConcurrencySchema = z.object({ group: z.string(), "cancel-in-progress": z.boolean() });
  const { concurrency, if: condition } = z
    .object({ jobs: z.object({ "sync-label": z.object({ if: z.string(), concurrency: ConcurrencySchema }) }) })
    .parse(parseYaml(await readFile(file, "utf8"))).jobs["sync-label"];

  expect(concurrency["cancel-in-progress"]).toBe(false);
  expect(concurrency.group).toContain(
    `(${condition}) && github.event.issue.number || format('unrelated-{0}', github.run_id)`,
  );
});

it.each([
  { name: "推了新提交", sha: "bbbbbbb2" },
  { name: "改了 PR 正文", sha: undefined },
])("重跑 ci 的当口$name，新的那遍正被挤掉、还没结束：等它结束再重跑", async ({ sha }) => {
  const github = new SlowlyCancellingGitHub(
    makeRun({ id: 1001, workflow: "ci.yml", status: "completed" }),
  );
  const added = makeRun({
    id: 2002,
    workflow: "ci.yml",
    startedAtMs: github.now(),
    ...(sha === undefined ? {} : { sha }),
  });
  github.onRequest.rerun = (): void => {
    if (github.runs.includes(added)) return;
    github.headSha = added.sha;
    github.runs.push(added);
  };

  const outcome = await sync(github);
  await github.sleep(10 * MINUTE_MS);

  expect(outcome.errors).toEqual([]);
  expect(added).toMatchObject({ status: "in_progress", attempt: 2 });
  expect(github.comments).toEqual([]);
});

it("重跑 pr-policy-guard 的当口新起了一遍：它没有并发组、不会被挤掉，不许动新的", async () => {
  const github = new SlowlyCancellingGitHub(
    makeRun({ id: 1001, workflow: "pr-policy-guard.yml", status: "completed" }),
  );
  const added = makeRun({ id: 2002, workflow: "pr-policy-guard.yml", startedAtMs: github.now() });
  github.onRequest.rerun = (): void => {
    github.runs.push(added);
  };

  expect((await sync(github)).ok).toBe(true);

  expect(github.actionsOn(added)).toEqual([]);
  expect(added).toMatchObject({ status: "in_progress", attempt: 1 });
});

it("重跑 ci 以后才新起的一遍：是它挤掉了我们，不许动它", async () => {
  const old = makeRun({ id: 1001, workflow: "ci.yml", status: "completed" });
  const github = new SlowlyCancellingGitHub(old);
  const added = makeRun({ id: 2002, workflow: "ci.yml", startedAtMs: github.now() + 5_000 });
  const intercept: Intercept = (method, path) => {
    if (method === "GET" && path === `/pulls/${String(PR)}` && old.attempt > 1 && !github.runs.includes(added)) {
      github.nowMs += 5_000;
      github.runs.push(added);
    }
    return null;
  };

  expect((await sync(github, { intercept })).ok).toBe(true);

  expect(github.runs).toContain(added);
  expect(github.actionsOn(added)).toEqual([]);
});

it("取消打在别人刚重跑的那次上、很久都不结束：强制取消，再重跑", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml", endsAfterMs: { cancel: 5 * MINUTE_MS, force: 3_000 } });
  const github = new FakeGitHub(run);
  github.onRequest.cancel = (): void => {
    github.restart(run);
  };

  const outcome = await sync(github);
  await github.sleep(10 * MINUTE_MS);

  expect(outcome.errors).toEqual([]);
  expect(github.actionsOn(run)).toEqual(["cancel", "force-cancel", "rerun"]);
  expect(run).toMatchObject({ status: "in_progress", attempt: 3 });
  expect(github.comments).toEqual([]);
});

it("收尾时没查到检查：沿用第一轮的结果，不留言说一遍都没重跑", async () => {
  const run = makeRun({ id: 1001, workflow: "ci.yml", status: "completed" });
  const github = new FakeGitHub(run);

  const outcome = await sync(github, {
    intercept: (method, path) =>
      method === "GET" && path === "/actions/runs" && run.attempt > 1 ? serverError() : null,
  });

  expect(outcome).toMatchObject({ ok: true, triggeredRunIds: [1001] });
  expect(outcome.skippedMessages.join("\n")).toContain("HTTP 502");
  expect(github.comments).toEqual([]);
});

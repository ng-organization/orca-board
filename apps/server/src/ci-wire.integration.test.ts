// 验收测试：#542（#427-2，CI 服务接上读 GitHub 底层）第 1、2、3、4、5、8 条。
// 只看外面看得到的：真起后台（startServer，临时 ORCA_HOME、端口 0、进程内假 herdr-core），经 HTTP 调 ci.list；
// 读 GitHub 走真的 createGithubCliAdapter，只把它调的 gh 换成假 gh（按 REST 路径回造好的 GitHub JSON，
// 并记下每次调用的路径和起止时间）。造的数据不用真机器名、真仓库名。夹具见 ci-wire-test-fixture.ts。
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GH_API_FORBIDDEN, GH_NOT_LOGGED_IN, writeFakeGh, type FakeGh } from "./adapters/github-cli-test-fixture.ts";
import {
  apiPathOf,
  arrayAt,
  barePath,
  ciList,
  cleanupCiWire,
  createAdapterProbe,
  ghJobJson,
  ghRunJson,
  ghRunnerJson,
  githubProject,
  localProject,
  maxOverlap,
  nonGithubRemoteProject,
  projectOf,
  queryOf,
  startCiServer,
  writeRoutedFakeGh,
  type AdapterProbe,
  type BoardProject,
  type World,
  type WorldRepo,
} from "./ci-wire-test-fixture.ts";
import type { startServer } from "./index.ts";
import { expectMatchesContract, rec } from "./service/ci-service-test-helpers.ts";

// ───────── 按约定对齐：只改这一节 ─────────
type StartServerOptions = NonNullable<Parameters<typeof startServer>[0]>;
/**
 * 把「建读 GitHub 适配器的工厂」挂进 startServer 的选项。后台启动时用它建（整个后台只建一个），
 * 关后台时调它的 dispose()。工厂签名同 createGithubCliAdapter；选项名按实现对齐。
 */
function withGithubAdapterFactory(options: StartServerOptions, probe: AdapterProbe): StartServerOptions {
  const merged = { ...options, createGithubCliAdapter: probe.factory };
  return merged;
}
/** 一次 ci.list 里同时在途的 GitHub 请求上限（#542 建议 4，跟实现里的常量对齐）。 */
const GH_CONCURRENCY_LIMIT = 4;
// ─────────────────────────────────────────

const activeFakeGhs: FakeGh[] = [];

afterEach(async () => {
  try {
    await cleanupCiWire();
  } finally {
    for (const gh of activeFakeGhs.splice(0)) gh.dispose();
  }
});

function createFakeGh(behavior: Parameters<typeof writeFakeGh>[0]): FakeGh {
  const gh = writeFakeGh(behavior);
  activeFakeGhs.push(gh);
  return gh;
}

function start(projects: readonly BoardProject[], probe: AdapterProbe): ReturnType<typeof startCiServer> {
  return startCiServer(projects, (options) => withGithubAdapterFactory(options, probe));
}

const OWNER = "fixture-user";
const REPO = "app-alpha";

/** 一个个人账号仓库：排队 1 条、正在跑 1 条（自托管 + GitHub 机器各一个任务）、跑完 2 条，仓库级机器 2 台。 */
function userRepoWorld(): { world: World; queued: Record<string, unknown>; running: Record<string, unknown>; done: Record<string, unknown>[] } {
  const queued = ghRunJson(OWNER, REPO, { status: "queued", name: "lint", head_branch: "feature-q", run_started_at: "2026-12-11T09:00:00Z" });
  const running = ghRunJson(OWNER, REPO, { status: "in_progress", run_started_at: "2026-12-11T08:30:00Z" });
  const done = [
    ghRunJson(OWNER, REPO, { status: "completed", conclusion: "success", run_started_at: "2026-12-11T07:00:00Z" }),
    ghRunJson(OWNER, REPO, { status: "completed", conclusion: "failure", run_started_at: "2026-12-11T06:00:00Z" }),
  ];
  const repo: WorldRepo = {
    ownerType: "User",
    runs: [queued, running, ...done],
    jobs: {
      [String(queued["id"])]: [ghJobJson(OWNER, REPO, queued["id"], { name: "lint-job", status: "queued" })],
      [String(running["id"])]: [
        ghJobJson(OWNER, REPO, running["id"], { name: "on-box", runner_name: "fixture-box-01", runner_group_name: "Default", labels: ["self-hosted"] }),
        ghJobJson(OWNER, REPO, running["id"], { name: "on-hosted", runner_name: "GitHub Actions 7", runner_group_name: "GitHub Actions" }),
      ],
    },
    runners: [ghRunnerJson("fixture-box-01", "online", true, ["self-hosted", "linux"]), ghRunnerJson("fixture-box-02", "offline", false, ["self-hosted"])],
  };
  return { world: { [`${OWNER}/${REPO}`]: repo }, queued, running, done };
}

describe("#542 第 1 条 真接上", () => {
  it("#542 第 1 条 起后台、假 gh 回运行和机器，ci.list 经 HTTP 返回这些数据并过约定校验", async () => {
    const { world, queued, running, done } = userRepoWorld();
    const gh = writeRoutedFakeGh(world, 0);
    const project = githubProject(OWNER, REPO);
    const server = await start([project], createAdapterProbe(gh.command));

    const { status, body } = await ciList(server);
    expect(status).toBe(200);
    await expectMatchesContract(body);
    const p = projectOf(body, project.summary.id);
    expect(rec(p)["error"]).toBeNull();
    expect(arrayAt(p, "queued").map((r) => rec(r)["htmlUrl"])).toEqual([queued["html_url"]]);
    expect(arrayAt(p, "inProgress").map((r) => rec(r)["htmlUrl"])).toEqual([running["html_url"]]);
    expect(arrayAt(p, "completed").map((r) => rec(r)["htmlUrl"])).toEqual(done.map((r) => r["html_url"]));
    const jobs = arrayAt(p, "inProgress").flatMap((r) => arrayAt(r, "jobs"));
    expect(jobs.map((j) => rec(j)["runnerName"])).toEqual(expect.arrayContaining(["fixture-box-01", "GitHub Actions 7"]));
    expect(arrayAt(rec(p)["runners"], "items").map((r) => rec(r)["name"]).sort()).toEqual(["fixture-box-01", "fixture-box-02"]);
  });
});

describe("#542 第 2 条 只算 GitHub 项目", () => {
  it("#542 第 2 条 看板上有 GitHub 项目、本地项目、远端不是 GitHub 的项目，ci.list 只返回 GitHub 那个", async () => {
    const gh = writeRoutedFakeGh(userRepoWorld().world, 0);
    const gp = githubProject(OWNER, REPO);
    const projects = [gp, localProject("app-local"), nonGithubRemoteProject("gitlab.example.com", "fixture-group", "app-gamma")];
    const server = await start(projects, createAdapterProbe(gh.command));

    const { status, body } = await ciList(server);
    expect(status).toBe(200);
    await expectMatchesContract(body);
    expect(arrayAt(body, "projects").map((p) => rec(p)["projectId"])).toEqual([gp.summary.id]);
  });
});

describe("#542 第 3 条 失败原因一处定义：项目标的出错种类就是共用 6 种里对应的那个", () => {
  const cases: ReadonlyArray<{ readonly kind: string; readonly probe: () => AdapterProbe }> = [
    { kind: "gh_not_found", probe: () => createAdapterProbe(join(realpathSync(tmpdir()), "orca-542-no-such-dir", "gh")) },
    { kind: "not_logged_in", probe: () => createAdapterProbe(createFakeGh(GH_NOT_LOGGED_IN).command) },
    { kind: "no_access", probe: () => createAdapterProbe(createFakeGh(GH_API_FORBIDDEN).command) },
    {
      kind: "timeout",
      probe: () => {
        const probe = createAdapterProbe(createFakeGh({ stdout: "{}", sleepMs: 4_000 }).command);
        probe.timeoutMs = 200;
        return probe;
      },
    },
  ];
  it.each(cases)("#542 第 3 条 假 gh 造出 $kind 时 ci.list 里项目的出错种类是 $kind", async ({ kind, probe }) => {
    const project = githubProject(OWNER, REPO);
    const server = await start([project], probe());
    const { status, body } = await ciList(server);
    expect(status).toBe(200);
    await expectMatchesContract(body);
    expect(rec(projectOf(body, project.summary.id))["error"]).toBe(kind);
  });
});

describe("#542 第 4 条 并发上限", () => {
  it(`#542 第 4 条 10 个项目各有正在跑的运行时，一次 ci.list 里同时在途的 GitHub 请求不超过 ${String(GH_CONCURRENCY_LIMIT)}`, async () => {
    const projects: BoardProject[] = [];
    const world: Record<string, WorldRepo> = {};
    for (let i = 0; i < 10; i += 1) {
      const repo = `app-par-${String(i)}`;
      const r = ghRunJson(OWNER, repo, { status: "in_progress" });
      const onBox = { runner_name: "fixture-box-01", runner_group_name: "Default", labels: ["self-hosted"] };
      world[`${OWNER}/${repo}`] = {
        ownerType: "User",
        runs: [r],
        jobs: { [String(r["id"])]: [ghJobJson(OWNER, repo, r["id"], onBox)] },
        runners: [ghRunnerJson("fixture-box-01", "online", true, ["self-hosted"])],
      };
      projects.push(githubProject(OWNER, repo));
    }
    const gh = writeRoutedFakeGh(world, 60);
    const server = await start(projects, createAdapterProbe(gh.command));

    const { status, body } = await ciList(server);
    expect(status).toBe(200);
    expect(arrayAt(body, "projects")).toHaveLength(10);
    for (const p of arrayAt(body, "projects")) expect(rec(p)["error"]).toBeNull();
    const calls = gh.calls();
    expect(calls.filter((c) => /\/actions\/runs\/\d+\/jobs$/u.test(barePath(apiPathOf(c))))).toHaveLength(10);
    expect(maxOverlap(calls)).toBeLessThanOrEqual(GH_CONCURRENCY_LIMIT);
  });
});

describe("#542 第 5 条 分页", () => {
  it("#542 第 5 条 机器、任务、排队中、正在跑的请求路径都带 per_page=100", async () => {
    const gh = writeRoutedFakeGh(userRepoWorld().world, 0);
    const server = await start([githubProject(OWNER, REPO)], createAdapterProbe(gh.command));
    expect((await ciList(server)).status).toBe(200);

    const paths = gh.calls().map(apiPathOf);
    const isRuns = (p: string, status: string): boolean => barePath(p).endsWith("/actions/runs") && queryOf(p).get("status") === status;
    const groups = {
      runners: paths.filter((p) => barePath(p).endsWith("/actions/runners")),
      jobs: paths.filter((p) => /\/actions\/runs\/\d+\/jobs$/u.test(barePath(p))),
      queued: paths.filter((p) => isRuns(p, "queued")),
      inProgress: paths.filter((p) => isRuns(p, "in_progress")),
    };
    for (const [name, list] of Object.entries(groups)) {
      expect(list.length, `${name} 没被请求`).toBeGreaterThan(0);
      for (const p of list) expect(queryOf(p).get("per_page"), `${name}: ${p}`).toBe("100");
    }
  });
});

describe("#542 第 8 条 只有一个适配器", () => {
  it("#542 第 8 条 后台启动只建一个读 GitHub 的适配器实例，关闭后台时它被 dispose()", async () => {
    const gh = writeRoutedFakeGh(userRepoWorld().world, 0);
    const probe = createAdapterProbe(gh.command);
    const server = await start([githubProject(OWNER, REPO)], probe);
    expect(probe.created).toBe(1);

    expect((await ciList(server)).status).toBe(200);
    expect((await ciList(server)).status).toBe(200);
    expect(probe.created).toBe(1);
    expect(probe.disposed).toBe(0);

    await server.stop();
    expect(probe.created).toBe(1);
    expect(probe.disposed).toBe(1);
  });
});

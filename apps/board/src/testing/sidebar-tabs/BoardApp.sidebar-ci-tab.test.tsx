// @vitest-environment happy-dom
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  ALPHA_BRANCHES,
  ALPHA_RUNNERS,
  ALPHA_RUNS,
  ALPHA_WORKFLOWS,
  BETA_RUNS,
  FakeCiApi,
  JOBS,
  STARTED_MINUTES,
  makeCiProjects,
  makeCiProjectsWithUnknownJob,
} from "./sidebar-ci-test-data.ts";
import {
  CI_TAB_LABEL,
  containerOf,
  groupLabelOf,
  isBefore,
  openBoardWithCi,
  openCi,
  openCiPage,
  rowFor,
  runLink,
  textNodesOf,
  waitForRun,
  wordsOf,
} from "./sidebar-ci-test-fixture.tsx";
import {
  ALPHA,
  BETA,
  OPEN_AGENT,
  bottomEntryByTestId,
  chooseFilter,
  conversationListShown,
  detailStage,
  issuesPage,
  keysWithValue,
  openIssuesPage,
  readFilter,
  setViewportWidth,
  textOf,
} from "./sidebar-issues-test-fixture.tsx";
import { moreMenuTexts, openBoardPage, openMoreMenu } from "./open-board-page-test-fixture.ts";

// #546 验收标准 1–7（按 #648 U11 更新，组件测试，宽屏 1280px）：通过左栏底部「CI」入口在右侧主区显示 CI 页（运行列表、机器、筛选），左栏保留对话列表。

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

const PROJECT_NAMES = [ALPHA, BETA] as const;

it("#546 第 1 条（按 #648 U11 更新）：左栏底部「更多」里有「CI」，点了在右侧主区显示 CI 页且左栏保留对话列表；切回对话或切到工单再切回 CI 照常", async () => {
  const ci = new FakeCiApi(makeCiProjects());
  const { user, sidebar } = await openBoardWithCi("zh-CN", ci);
  expect(moreMenuTexts(await openMoreMenu((el) => user.click(el), sidebar)), "左栏底部「更多」里有「CI」").toContain(CI_TAB_LABEL);
  const zhKeys = keysWithValue("zh-CN", CI_TAB_LABEL);
  expect(keysWithValue("en", CI_TAB_LABEL).filter((key) => zhKeys.includes(key)), "「CI」入口文字来自两份词典的同一个键").not.toEqual([]);

  const page = await openCiPage(user, sidebar);
  await waitForRun(page, ALPHA_RUNS.queued);
  expect(conversationListShown(sidebar), "主区显示 CI 页时左栏对话列表依然可见").toBe(true);
  expect(issuesPage(), "CI 页时工单页不显示").toBeNull();
  expect(screen.queryByTestId("conversation-view"), "CI 页时主区不显示对话视图").toBeNull();

  const agentRow = sidebar.querySelector<HTMLElement>(`[data-testid="agent-open-${OPEN_AGENT}"]`);
  if (agentRow === null) throw new Error(`missing agent-open-${OPEN_AGENT}`);
  await user.click(agentRow);
  await waitFor(() => { expect(screen.queryByTestId("conversation-view"), "点左栏对话后主区回到对话视图").not.toBeNull(); });
  expect(bottomEntryByTestId(sidebar, "more-open-button").getAttribute("aria-pressed"), "切走后「更多」不再按下").toBe("false");

  await openBoardPage((el) => user.click(el), "issues");
  await waitFor(() => {
    const stage = detailStage();
    expect(stage !== null ? issuesPage(stage) : null, "切到「工单」后主区工单页出来").not.toBeNull();
  });

  const again = await openCiPage(user, sidebar);
  await waitForRun(again, ALPHA_RUNS.running);
  expect(conversationListShown(sidebar), "再切回 CI，左栏对话列表依然可见").toBe(true);
});

it("#546 第 2 条：排队中、正在跑、跑完的运行分在三组，每行有工作流名、分支、开始了多久", async () => {
  const { page } = await openCi("en", new FakeCiApi(makeCiProjects()));
  await waitForRun(page, ALPHA_RUNS.success);
  const cases = [
    { url: ALPHA_RUNS.queued, workflow: ALPHA_WORKFLOWS.queued, branch: ALPHA_BRANCHES.queued },
    { url: ALPHA_RUNS.running, workflow: ALPHA_WORKFLOWS.running, branch: ALPHA_BRANCHES.running },
    { url: ALPHA_RUNS.success, workflow: ALPHA_WORKFLOWS.done, branch: ALPHA_BRANCHES.done },
  ];
  const minutes = new RegExp(`(^|\\D)${String(STARTED_MINUTES)}(\\D|$)`, "u");
  for (const c of cases) {
    const row = rowFor(page, c.url);
    expect(textOf(row), `${c.url} 这行有工作流名`).toContain(c.workflow);
    expect(textOf(row), `${c.url} 这行有分支`).toContain(c.branch);
    expect(minutes.test(wordsOf(row)), `${c.url} 这行显示开始了 ${String(STARTED_MINUTES)} 分钟`).toBe(true);
  }
  const labelOf = (url: string): string | null => {
    const link = runLink(page, url);
    return link === null ? null : groupLabelOf(page, link, PROJECT_NAMES);
  };
  const groups = { queued: labelOf(ALPHA_RUNS.queued), running: labelOf(ALPHA_RUNS.running), done: labelOf(ALPHA_RUNS.success) };
  expect(groups.queued ?? "", "排队中那组的标题").toMatch(/queue/iu);
  expect(groups.running ?? "", "正在跑那组的标题").toMatch(/progress|running/iu);
  expect(groups.done ?? "", "跑完那组的标题").toMatch(/complete|finish|done|recent/iu);
  expect(new Set(Object.values(groups)).size, "三组标题各不相同").toBe(3);
  expect([labelOf(ALPHA_RUNS.failure), labelOf(ALPHA_RUNS.cancelled)], "三个跑完的都在跑完那组").toEqual([groups.done, groups.done]);
});

it("#546 第 3 条：跑完的「过」「没过」「取消」三种行各有不同的文字标记（不只是颜色）", async () => {
  const { page } = await openCi("en", new FakeCiApi(makeCiProjects()));
  await waitForRun(page, ALPHA_RUNS.cancelled);
  const success = wordsOf(rowFor(page, ALPHA_RUNS.success));
  const failure = wordsOf(rowFor(page, ALPHA_RUNS.failure));
  const cancelled = wordsOf(rowFor(page, ALPHA_RUNS.cancelled));
  expect(new Set([success, failure, cancelled]).size, "三行工作流名、分支、时间都一样，只差结论；文字得各不相同").toBe(3);
  expect(success, "「过」的行有表示通过的字").toMatch(/pass|succe/iu);
  expect(success, "「过」的行没有失败、取消的字").not.toMatch(/fail|cancel/iu);
  expect(failure, "「没过」的行有表示失败的字").toMatch(/fail/iu);
  expect(failure, "「没过」的行没有通过、取消的字").not.toMatch(/pass|succe|cancel/iu);
  expect(cancelled, "「取消」的行有表示取消的字").toMatch(/cancel/iu);
  expect(cancelled, "「取消」的行没有通过、失败的字").not.toMatch(/pass|succe|fail/iu);
  cleanup();

  const zh = await openCi("zh-CN", new FakeCiApi(makeCiProjects()));
  await waitForRun(zh.page, ALPHA_RUNS.cancelled);
  const zhRows = [ALPHA_RUNS.success, ALPHA_RUNS.failure, ALPHA_RUNS.cancelled].map((url) => wordsOf(rowFor(zh.page, url)));
  expect(new Set(zhRows).size, "中文界面三种结论的行文字也各不相同").toBe(3);
});

it("#546 第 4 条：正在跑的运行里，自托管、GitHub 的机器、还没分到、未知四种任务各显示对的标记和机器名", async () => {
  const { page } = await openCi("en", new FakeCiApi(makeCiProjectsWithUnknownJob()));
  await waitForRun(page, ALPHA_RUNS.running);
  const jobNames = Object.values(JOBS).map((j) => j.name);
  const jobWords = (name: string): string => wordsOf(containerOf(page, name, jobNames.filter((other) => other !== name)));
  const self = jobWords(JOBS.selfHosted.name);
  const github = jobWords(JOBS.githubHosted.name);
  const unassigned = jobWords(JOBS.unassigned.name);
  const unknown = jobWords(JOBS.unknown.name);

  expect(self, "自托管任务显示机器名").toContain(JOBS.selfHosted.runner);
  expect(self, "自托管任务有「自托管」标记").toMatch(/self[- ]?hosted/iu);
  expect(github, "GitHub 机器上的任务显示机器名").toContain(JOBS.githubHosted.runner);
  expect(github, "GitHub 机器上的任务有「GitHub 的机器」标记").toMatch(/github/iu);
  expect(github, "GitHub 机器上的任务不标自托管").not.toMatch(/self/iu);
  expect(unassigned, "还没分到机器的任务有「还没分到」标记").toMatch(/unassigned|not (yet )?assigned|waiting|pending|no runner/iu);
  expect(unassigned, "还没分到的任务不标自托管、GitHub、未知").not.toMatch(/self|github|unknown/iu);
  expect(unknown, "未知机器上的任务显示机器名").toContain(JOBS.unknown.runner);
  expect(unknown, "未知机器上的任务有「未知」标记").toMatch(/unknown/iu);
  expect(unknown, "未知机器上的任务不标自托管、GitHub").not.toMatch(/self|github/iu);
});

it("#546 第 5 条：每行是指向那次运行 html_url 的链接，新标签页打开，带 noopener noreferrer", async () => {
  const { page } = await openCi("zh-CN", new FakeCiApi(makeCiProjects()));
  await waitForRun(page, BETA_RUNS.done);
  const urls = [...Object.values(ALPHA_RUNS), ...Object.values(BETA_RUNS)];
  const seen = urls.map((url) => {
    const link = runLink(page, url);
    const rel = (link?.getAttribute("rel") ?? "").split(/\s+/u);
    return { url, found: link !== null, target: link?.getAttribute("target") ?? null, noopener: rel.includes("noopener"), noreferrer: rel.includes("noreferrer") };
  });
  expect(seen, "每次运行都有链接，target=_blank，rel 含 noopener 和 noreferrer").toEqual(
    urls.map((url) => ({ url, found: true, target: "_blank", noopener: true, noreferrer: true })),
  );
});

function expectSeparatedByProject(page: HTMLElement, projects: readonly { readonly name: string; readonly urls: readonly string[] }[]): void {
  const placed = projects.map((p) => {
    const links = p.urls.map((url) => runLink(page, url));
    if (links.some((l) => l === null)) throw new Error(`「全部项目」时 ${p.name} 的运行没有全显示`);
    const sorted = links.filter((l): l is HTMLAnchorElement => l !== null).sort((a, b) => (isBefore(a, b) ? -1 : 1));
    const first = sorted[0];
    const last = sorted.at(-1);
    if (first === undefined || last === undefined) throw new Error("no links");
    return { name: p.name, first, last };
  }).sort((a, b) => (isBefore(a.first, b.first) ? -1 : 1));
  placed.forEach((p, i) => {
    const prev = placed[i - 1];
    if (prev !== undefined) expect(isBefore(prev.last, p.first), `${prev.name} 和 ${p.name} 的运行不交错`).toBe(true);
    const named = textNodesOf(page).some((n) => n.data.includes(p.name) && isBefore(n, p.first) && (prev === undefined || isBefore(prev.last, n)));
    expect(named, `${p.name} 的运行前面有它的项目名（按项目分段）`).toBe(true);
  });
}

it("#546 第 6 条：筛选选一个项目只显示它的运行和机器；「全部项目」两个都显示、按项目分开；筛选状态跟工单页共用", async () => {
  const ci = new FakeCiApi(makeCiProjects());
  const { user, sidebar } = await openBoardWithCi("zh-CN", ci);
  const allProjects = zhCnMessages["board.sidebar_project_filter_all"];

  const issues = await openIssuesPage(user, sidebar);
  await chooseFilter(user, issues, BETA);
  const page = await openCiPage(user, sidebar);
  expect((await readFilter(user, page)).selected, "在工单页选了乙，切到 CI 页还是乙").toBe(BETA);
  await waitForRun(page, BETA_RUNS.running);
  expect(runLink(page, ALPHA_RUNS.queued), "只选乙时不显示甲的运行").toBeNull();
  expect(textOf(page), "只选乙时不显示甲的机器").not.toContain(ALPHA_RUNNERS.onlineBusy);

  await chooseFilter(user, page, allProjects);
  await waitForRun(page, ALPHA_RUNS.queued);
  await waitForRun(page, BETA_RUNS.running);
  expect(textOf(page), "「全部项目」时显示甲的机器").toContain(ALPHA_RUNNERS.onlineBusy);
  expectSeparatedByProject(page, [
    { name: ALPHA, urls: Object.values(ALPHA_RUNS) },
    { name: BETA, urls: Object.values(BETA_RUNS) },
  ]);

  await chooseFilter(user, page, ALPHA);
  await waitFor(() => { expect(runLink(page, BETA_RUNS.running), "只选甲时不显示乙的运行").toBeNull(); });
  await waitForRun(page, ALPHA_RUNS.running);
  expect(textOf(page), "只选甲时显示甲的机器").toContain(ALPHA_RUNNERS.onlineIdle);

  const back = await openIssuesPage(user, sidebar);
  expect((await readFilter(user, back)).selected, "在 CI 页选了甲，切回工单页还是甲").toBe(ALPHA);
});

it("#546 第 7 条：自托管机器显示名字、在线/离线、忙/闲；机器读不到（no_access）时显示词典里的话，运行照常显示", async () => {
  const { page } = await openCi("en", new FakeCiApi(makeCiProjects()));
  await waitForRun(page, BETA_RUNS.running);
  const names = Object.values(ALPHA_RUNNERS);
  const runnerWords = (name: string): string => wordsOf(containerOf(page, name, names.filter((other) => other !== name), { skipLinks: true }));
  const busy = runnerWords(ALPHA_RUNNERS.onlineBusy);
  const idle = runnerWords(ALPHA_RUNNERS.onlineIdle);
  const offline = runnerWords(ALPHA_RUNNERS.offlineIdle);
  expect(busy, "一号机器：在线").toMatch(/\bonline\b/iu);
  expect(busy, "一号机器：运行中").toMatch(/\bin progress\b/iu);
  expect(busy, "一号机器不标离线、空闲、busy").not.toMatch(/\boffline\b|\bidle\b|\bbusy\b/iu);
  expect(idle, "二号机器：在线").toMatch(/\bonline\b/iu);
  expect(idle, "二号机器：空闲").toMatch(/\bidle\b/iu);
  expect(idle, "二号机器不标离线、运行中、busy").not.toMatch(/\boffline\b|\bin progress\b|\bbusy\b/iu);
  expect(offline, "三号机器：离线").toMatch(/\boffline\b/iu);
  expect(offline, "三号机器不标在线、运行中、空闲、busy").not.toMatch(/\bonline\b|\bin progress\b|\bidle\b|\bbusy\b/iu);

  expect(textOf(page), "乙的机器读不到：显示词典里 no_access 的话").toContain(enMessages["errors.github.no_access"]);
  expect([runLink(page, BETA_RUNS.running) !== null, runLink(page, BETA_RUNS.done) !== null], "乙的运行照常显示").toEqual([true, true]);
});

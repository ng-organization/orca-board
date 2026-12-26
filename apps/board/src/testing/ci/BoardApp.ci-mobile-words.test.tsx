// @vitest-environment happy-dom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  FakeCiApi,
  NOW_ISO,
  type FakeCiProject,
} from "../sidebar-tabs/sidebar-ci-test-data.ts";
import {
  openCi,
  runLink,
  waitForRun,
} from "../sidebar-tabs/sidebar-ci-test-fixture.tsx";
import {
  ALPHA,
  ALPHA_ID,
  BETA,
  BETA_ID,
  chooseFilter,
  detailStage,
  setViewportWidth,
  textOf,
} from "../sidebar-tabs/sidebar-issues-test-fixture.tsx";
import { switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const OWNER = "example-org";
const STARTED_AT = "2026-12-07T10:03:00.000Z";
const GH_HOSTED_NAME = "GitHub Actions 9000012345";
const SELF_HOSTED_NAME = "fake-self-runner-01";
const RUNNER_ONLINE_BUSY = "fake-node-active-01";
const RUNNER_ONLINE_IDLE = "fake-node-idle-02";
const RUNNER_OFFLINE_IDLE = "fake-node-offline-03";
const RUNNER_OFFLINE_BUSY = "fake-node-offline-04";
const MERGE_QUEUE_BRANCH = "gh-readonly-queue/main/pr-1534-362d5bd13a0b4c";
const UNKNOWN_QUEUE_BRANCH = "gh-readonly-queue/main/no-pr-ref-abcdef987654";
const NORMAL_BRANCH = "feat/ci-short-copy";

const URLS = {
  queuedMerge: `https://github.com/${OWNER}/${ALPHA}/actions/runs/5101`,
  running: `https://github.com/${OWNER}/${ALPHA}/actions/runs/5102`,
  doneQueueNoPr: `https://github.com/${OWNER}/${ALPHA}/actions/runs/5103`,
  doneNormal: `https://github.com/${OWNER}/${ALPHA}/actions/runs/5104`,
} as const;

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

function buildProjects(): FakeCiProject[] {
  return [
    {
      projectId: ALPHA_ID,
      projectName: ALPHA,
      owner: OWNER,
      repo: ALPHA,
      queued: [
        {
          id: 5101,
          workflowName: "wf-merge-queue",
          branch: MERGE_QUEUE_BRANCH,
          event: "merge_group",
          startedAt: STARTED_AT,
          htmlUrl: URLS.queuedMerge,
          jobs: [],
          jobsError: null,
        },
      ],
      inProgress: [
        {
          id: 5102,
          workflowName: "wf-runner-kinds",
          branch: NORMAL_BRANCH,
          event: "push",
          startedAt: STARTED_AT,
          htmlUrl: URLS.running,
          jobs: [
            {
              id: 6101,
              name: "job-self-check",
              status: "in_progress",
              runnerKind: "self_hosted",
              runnerName: SELF_HOSTED_NAME,
              htmlUrl: `${URLS.running}/job/6101`,
            },
            {
              id: 6102,
              name: "job-hosted-check",
              status: "in_progress",
              runnerKind: "github_hosted",
              runnerName: GH_HOSTED_NAME,
              htmlUrl: `${URLS.running}/job/6102`,
            },
          ],
          jobsError: null,
        },
      ],
      completed: [
        {
          id: 5103,
          workflowName: "wf-no-pr-branch",
          branch: UNKNOWN_QUEUE_BRANCH,
          event: "merge_group",
          startedAt: STARTED_AT,
          htmlUrl: URLS.doneQueueNoPr,
          conclusion: "success",
        },
        {
          id: 5104,
          workflowName: "wf-normal-branch",
          branch: NORMAL_BRANCH,
          event: "push",
          startedAt: STARTED_AT,
          htmlUrl: URLS.doneNormal,
          conclusion: "failure",
        },
      ],
      runners: {
        status: "available",
        items: [
          { name: RUNNER_ONLINE_BUSY, online: true, busy: true, labels: ["self-hosted"] },
          { name: RUNNER_ONLINE_IDLE, online: true, busy: false, labels: ["self-hosted"] },
          { name: RUNNER_OFFLINE_IDLE, online: false, busy: false, labels: ["self-hosted"] },
          { name: RUNNER_OFFLINE_BUSY, online: false, busy: true, labels: ["self-hosted"] },
        ],
      },
      error: null,
    },
    {
      projectId: BETA_ID,
      projectName: BETA,
      owner: OWNER,
      repo: BETA,
      queued: [],
      inProgress: [],
      completed: [],
      runners: { status: "available", items: [] },
      error: null,
    },
  ];
}

function readSubpageHeaderText(): string {
  const stage = detailStage();
  const header = stage?.querySelector<HTMLElement>(".main-subpage-view > header.detail-header") ?? null;
  return (header?.textContent ?? "").replace(/\s+/gu, " ").trim();
}

function findRunnerRow(page: HTMLElement, runnerName: string): HTMLElement {
  const rows = Array.from(page.querySelectorAll<HTMLElement>("li"));
  const matched = rows.find((li) => textOf(li).includes(runnerName));
  if (matched === undefined) {
    throw new Error(`missing runner row for ${runnerName} (NOW_ISO=${NOW_ISO})`);
  }
  return matched;
}

function findJobRow(page: HTMLElement, jobName: string): HTMLElement {
  const rows = Array.from(page.querySelectorAll<HTMLElement>("li"));
  const matched = rows.find((li) => textOf(li).includes(jobName));
  if (matched === undefined) {
    throw new Error(`missing job row for ${jobName}`);
  }
  return matched;
}

function visibleTextWithoutSrOnly(el: HTMLElement): string {
  const clone = el.cloneNode(true);
  if (clone instanceof Element) {
    for (const hidden of clone.querySelectorAll(".sr-only, [hidden]")) {
      hidden.remove();
    }
    return clone.textContent.replace(/\s+/gu, " ").trim();
  }
  return textOf(el);
}

function srOnlyTextOf(el: HTMLElement): string {
  return Array.from(el.querySelectorAll<HTMLElement>(".sr-only"))
    .map((node) => node.textContent.replace(/\s+/gu, " ").trim())
    .filter((text) => text.length > 0)
    .join(" ");
}

function titleHintsOf(el: HTMLElement): string {
  const nodes = [el, ...Array.from(el.querySelectorAll<HTMLElement>("[title]"))];
  return nodes
    .map((node) => node.getAttribute("title") ?? "")
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

function hasAriaHiddenLeafWithText(el: HTMLElement, expectedText: string): boolean {
  return Array.from(el.querySelectorAll<HTMLElement>('[aria-hidden="true"]')).some(
    (node) => node.textContent.replace(/\s+/gu, " ").trim() === expectedText,
  );
}

function assertOfflineRunner(page: HTMLElement, runnerName: string, locale: "zh-CN" | "en"): string {
  const row = findRunnerRow(page, runnerName);
  const visible = visibleTextWithoutSrOnly(row);
  const aria = row.getAttribute("aria-label") ?? "";
  const offlineLabel = locale === "zh-CN" ? "离线" : "Offline";
  expect(visible).toContain(offlineLabel);
  expect(visible).not.toMatch(/闲|空闲|忙|运行中|\b(?:Idle|Busy|In progress)\b|·/iu);
  expect(aria).toContain(offlineLabel);
  expect(aria).not.toMatch(/闲|空闲|忙|运行中|\b(?:Idle|Busy|In progress)\b/iu);
  return visible;
}

function resolveOnlineActivity(locale: "zh-CN" | "en", busy: boolean): string {
  if (locale === "zh-CN") {
    return busy ? "运行中" : "空闲";
  }
  return busy ? "In progress" : "Idle";
}

function assertOnlineRunner(
  page: HTMLElement,
  runnerName: string,
  locale: "zh-CN" | "en",
  busy: boolean,
): string {
  const row = findRunnerRow(page, runnerName);
  const visible = visibleTextWithoutSrOnly(row);
  const aria = row.getAttribute("aria-label") ?? "";
  const onlineLabel = locale === "zh-CN" ? "在线" : "Online";
  const expectedActivity = resolveOnlineActivity(locale, busy);
  expect(visible).toContain(onlineLabel);
  expect(visible).toContain(expectedActivity);
  expect(visible).not.toMatch(/(?<![\u4e00-\u9fff])[忙闲](?![\u4e00-\u9fff])|\bBusy\b/iu);
  expect(aria).toContain(expectedActivity);
  return visible;
}

describe("expected red before #2024 implementation", () => {
  it("中文机器状态：在线忙写运行中、在线闲写空闲、离线只写离线，不再出现忙/闲/离线·闲", async () => {
    const { page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.running);

    const busyRow = findRunnerRow(page, RUNNER_ONLINE_BUSY);
    const idleRow = findRunnerRow(page, RUNNER_ONLINE_IDLE);
    const offlineIdleRow = findRunnerRow(page, RUNNER_OFFLINE_IDLE);
    const offlineBusyRow = findRunnerRow(page, RUNNER_OFFLINE_BUSY);

    expect(textOf(busyRow)).toContain("在线");
    expect(textOf(busyRow)).toContain("运行中");
    expect(textOf(busyRow)).not.toMatch(/(?<![\u4e00-\u9fff])忙(?![\u4e00-\u9fff])/u);

    expect(textOf(idleRow)).toContain("在线");
    expect(textOf(idleRow)).toContain("空闲");
    expect(textOf(idleRow)).not.toMatch(/(?<![\u4e00-\u9fff])闲(?![\u4e00-\u9fff])/u);

    expect(textOf(offlineIdleRow)).toContain("离线");
    expect(textOf(offlineIdleRow)).not.toMatch(/闲|空闲|忙|运行中|·/u);
    expect(textOf(offlineBusyRow)).toContain("离线");
    expect(textOf(offlineBusyRow)).not.toMatch(/闲|空闲|忙|运行中|·/u);

    expect(busyRow.getAttribute("aria-label") ?? "").toContain(RUNNER_ONLINE_BUSY);
    expect(busyRow.getAttribute("aria-label") ?? "").toContain("运行中");
    expect(idleRow.getAttribute("aria-label") ?? "").toContain("空闲");
    expect(offlineIdleRow.getAttribute("aria-label") ?? "").toContain("离线");
    expect(offlineIdleRow.getAttribute("aria-label") ?? "").not.toMatch(/闲|空闲/u);
  });

  it("英文机器状态：在线忙写 In progress、在线闲写 Idle、离线只写 Offline，不再出现 Busy", async () => {
    const { page } = await openCi("en", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.running);

    const busyRow = findRunnerRow(page, RUNNER_ONLINE_BUSY);
    const idleRow = findRunnerRow(page, RUNNER_ONLINE_IDLE);
    const offlineIdleRow = findRunnerRow(page, RUNNER_OFFLINE_IDLE);
    const offlineBusyRow = findRunnerRow(page, RUNNER_OFFLINE_BUSY);

    expect(textOf(busyRow)).toContain("Online");
    expect(textOf(busyRow)).toContain("In progress");
    expect(textOf(busyRow)).not.toMatch(/\bBusy\b/iu);

    expect(textOf(idleRow)).toContain("Online");
    expect(textOf(idleRow)).toContain("Idle");

    expect(textOf(offlineIdleRow)).toContain("Offline");
    expect(textOf(offlineIdleRow)).not.toMatch(/\b(Idle|Busy|In progress)\b|·/iu);
    expect(textOf(offlineBusyRow)).toContain("Offline");
    expect(textOf(offlineBusyRow)).not.toMatch(/\b(Idle|Busy|In progress)\b|·/iu);

    expect(busyRow.getAttribute("aria-label") ?? "").toContain("In progress");
    expect(offlineIdleRow.getAttribute("aria-label") ?? "").toContain("Offline");
    expect(offlineIdleRow.getAttribute("aria-label") ?? "").not.toMatch(/\bIdle\b/iu);
  });

  it("GitHub 托管任务中英文都不再带机器名，读屏通过 .sr-only 且悬停通过 title 各自保留全称", async () => {
    const { user, page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.running);

    const zhHosted = findJobRow(page, "job-hosted-check");
    const zhVisible = visibleTextWithoutSrOnly(zhHosted);
    expect(zhVisible).toContain("GitHub 托管");
    expect(zhVisible).not.toContain(GH_HOSTED_NAME);
    expect(zhVisible).not.toContain("GitHub 托管 ·");
    expect(hasAriaHiddenLeafWithText(zhHosted, "GitHub 托管")).toBe(true);
    expect(srOnlyTextOf(zhHosted)).toContain(`GitHub 托管 · ${GH_HOSTED_NAME}`);
    expect(titleHintsOf(zhHosted)).toContain(`GitHub 托管 · ${GH_HOSTED_NAME}`);

    await switchBoardLocale((el) => user.click(el));
    await waitFor(() => {
      const enHosted = findJobRow(page, "job-hosted-check");
      expect(visibleTextWithoutSrOnly(enHosted)).toContain("GitHub-hosted");
    });

    const enHosted = findJobRow(page, "job-hosted-check");
    const enVisible = visibleTextWithoutSrOnly(enHosted);
    expect(enVisible).not.toContain(GH_HOSTED_NAME);
    expect(enVisible).not.toContain("GitHub-hosted ·");
    expect(hasAriaHiddenLeafWithText(enHosted, "GitHub-hosted")).toBe(true);
    expect(srOnlyTextOf(enHosted)).toContain(`GitHub-hosted · ${GH_HOSTED_NAME}`);
    expect(titleHintsOf(enHosted)).toContain(`GitHub-hosted · ${GH_HOSTED_NAME}`);
  });

  it("合并队列分支中英文写成「合并队列 · #1534」/「Merge queue · #1534」，读屏通过 .sr-only 且悬停通过 title 各自保留完整分支名", async () => {
    const { user, page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.queuedMerge);

    const zhLink = runLink(page, URLS.queuedMerge);
    if (zhLink === null) throw new Error("missing merge queue run link");
    const zhVisible = visibleTextWithoutSrOnly(zhLink);
    expect(zhVisible).toContain("合并队列 · #1534");
    expect(zhVisible).not.toContain(MERGE_QUEUE_BRANCH);
    expect(hasAriaHiddenLeafWithText(zhLink, "合并队列 · #1534")).toBe(true);
    expect(srOnlyTextOf(zhLink)).toContain(MERGE_QUEUE_BRANCH);
    expect(titleHintsOf(zhLink)).toContain(MERGE_QUEUE_BRANCH);

    await switchBoardLocale((el) => user.click(el));
    await waitFor(() => {
      const enLink = runLink(page, URLS.queuedMerge);
      expect(enLink !== null ? visibleTextWithoutSrOnly(enLink) : "").toContain("Merge queue · #1534");
    });

    const enLink = runLink(page, URLS.queuedMerge);
    if (enLink === null) throw new Error("missing merge queue run link in en");
    const enVisible = visibleTextWithoutSrOnly(enLink);
    expect(enVisible).not.toContain(MERGE_QUEUE_BRANCH);
    expect(hasAriaHiddenLeafWithText(enLink, "Merge queue · #1534")).toBe(true);
    expect(srOnlyTextOf(enLink)).toContain(MERGE_QUEUE_BRANCH);
    expect(titleHintsOf(enLink)).toContain(MERGE_QUEUE_BRANCH);
  });

  it("CI 页头中英文以及筛选项目后都不再显示项目数和自托管机器数摘要行", async () => {
    const { user, page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.running);

    expect(readSubpageHeaderText()).not.toMatch(/个项目|台自托管机器/u);

    await switchBoardLocale((el) => user.click(el));
    await waitFor(() => {
      expect(textOf(page)).toContain("In progress");
    });
    expect(readSubpageHeaderText()).not.toMatch(/\bprojects?\b|\bself-hosted runners?\b/iu);

    await switchBoardLocale((el) => user.click(el));
    await chooseFilter(user, page, ALPHA);
    await waitFor(() => {
      expect(page.querySelector(`[data-testid="ci-project-${BETA_ID}"]`)).toBeNull();
    });
    expect(readSubpageHeaderText()).not.toMatch(/个项目|台自托管机器/u);
  });

  it("不变量：任意在线离线与忙闲状态组合在中英文下离线永不带活动词且在线只用定稿词", async () => {
    const onlineRunners = [
      { name: RUNNER_ONLINE_BUSY, busy: true },
      { name: RUNNER_ONLINE_IDLE, busy: false },
    ] as const;
    const offlineRunners = [RUNNER_OFFLINE_IDLE, RUNNER_OFFLINE_BUSY] as const;

    for (const locale of ["zh-CN", "en"] as const) {
      const { page } = await openCi(locale, new FakeCiApi(buildProjects()));
      await waitForRun(page, URLS.running);

      for (const runnerName of offlineRunners) {
        const visible = assertOfflineRunner(page, runnerName, locale);
        expect(visible).toContain(locale === "zh-CN" ? "离线" : "Offline");
      }
      for (const runner of onlineRunners) {
        const visible = assertOnlineRunner(page, runner.name, locale, runner.busy);
        expect(visible).toContain(locale === "zh-CN" ? "在线" : "Online");
      }
      cleanup();
    }
  });
});

describe("guard tests that stay green", () => {
  it("守住：认不出 PR 号的合并队列分支与普通分支照旧写原分支名", async () => {
    const { page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.doneQueueNoPr);

    const unknownLink = runLink(page, URLS.doneQueueNoPr);
    const normalLink = runLink(page, URLS.doneNormal);
    if (unknownLink === null || normalLink === null) {
      throw new Error("missing completed run links");
    }

    expect(textOf(unknownLink)).toContain(UNKNOWN_QUEUE_BRANCH);
    expect(textOf(normalLink)).toContain(NORMAL_BRANCH);
  });

  it("守住：自托管任务仍保留「自托管 · 机器名」/「Self-hosted · runner」", async () => {
    const { user, page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.running);

    const zhSelf = findJobRow(page, "job-self-check");
    expect(textOf(zhSelf)).toContain(`自托管 · ${SELF_HOSTED_NAME}`);

    await switchBoardLocale((el) => user.click(el));
    await waitFor(() => {
      const enSelf = findJobRow(page, "job-self-check");
      expect(textOf(enSelf)).toContain(`Self-hosted · ${SELF_HOSTED_NAME}`);
    });
  });

  it("守住：中文页三组标题和自托管机器区块仍在且位置不变", async () => {
    const { page } = await openCi("zh-CN", new FakeCiApi(buildProjects()));
    await waitForRun(page, URLS.running);

    const pageText = textOf(page);
    expect(pageText).toContain("排队中");
    expect(pageText).toContain("运行中");
    expect(pageText).toContain("最近完成");
    expect(pageText).toContain("自托管机器");
    expect(pageText).not.toMatch(/正在跑|最近跑完/u);
  });
});

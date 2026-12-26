import { API_PREFIX, ISSUE_GROUP_KEYS, type CiProject } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import {
  openBoardPage,
  switchBoardLocale,
  tapEntry,
} from "./board-open-page-test-fixture.ts";
import {
  openCiPage,
  withU14CiBoard,
  type U14ProjectIds,
} from "./board-u14-ci-page-test-fixture.ts";

const MIN_TAP_PX = 44;
const VIEWPORTS = [
  { name: "390x844", width: 390, height: 844 },
  { name: "320x568", width: 320, height: 568 },
] as const;

const LONG_PROJECT_NAME = "fake-super-long-project-display-name-for-mobile-truncation-verification";
const LONG_WORKFLOW_NAME = "wf-very-long-workflow-title-for-narrow-mobile-viewport-layout-check";
const LONG_RUNNER_NAME = "fake-self-hosted-long-runner-node-name-for-single-line-check-01";
const LONG_GH_HOSTED_NAME = "GitHub Actions 9999998888777766665555";
const LONG_MERGE_BRANCH = "gh-readonly-queue/main/pr-1534-362d5bd13a0b4c998877665544332211";
const LONG_UNKNOWN_BRANCH = "gh-readonly-queue/main/long-unrecognized-branch-name-without-pr-number-abcdef";
const LONG_DURATION_STARTED_AT = new Date(Date.now() - 117 * 60_000).toISOString();

function runUrl(repo: string, id: number): string {
  return `https://github.com/example-org/${repo}/actions/runs/${String(id)}`;
}

async function installEmptyIssuesRoute(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname.startsWith(`${API_PREFIX}/projects/`) && url.pathname.endsWith("/issues"),
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const projectId = decodeURIComponent(parts.at(-2) ?? "");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          projectId,
          groups: ISSUE_GROUP_KEYS.map((key) => ({ key, issues: [] })),
          truncated: false,
        }),
      });
    },
  );
}

function buildLongNameProjects(ids: U14ProjectIds): readonly CiProject[] {
  return [
    {
      projectId: ids.alpha,
      projectName: LONG_PROJECT_NAME,
      owner: "example-org",
      repo: "alpha-remote",
      error: null,
      queued: [
        {
          id: 8101,
          workflowName: "wf-long-queue-merge",
          branch: LONG_MERGE_BRANCH,
          event: "merge_group",
          startedAt: LONG_DURATION_STARTED_AT,
          htmlUrl: runUrl("alpha-remote", 8101),
          jobs: [],
          jobsError: null,
        },
      ],
      inProgress: [
        {
          id: 8102,
          workflowName: LONG_WORKFLOW_NAME,
          branch: LONG_UNKNOWN_BRANCH,
          event: "push",
          startedAt: LONG_DURATION_STARTED_AT,
          htmlUrl: runUrl("alpha-remote", 8102),
          jobs: [
            {
              id: 9101,
              name: "job-self-hosted-long",
              status: "in_progress",
              runnerKind: "self_hosted",
              runnerName: LONG_RUNNER_NAME,
              htmlUrl: `${runUrl("alpha-remote", 8102)}/job/9101`,
            },
            {
              id: 9102,
              name: "job-github-hosted-long",
              status: "in_progress",
              runnerKind: "github_hosted",
              runnerName: LONG_GH_HOSTED_NAME,
              htmlUrl: `${runUrl("alpha-remote", 8102)}/job/9102`,
            },
          ],
          jobsError: null,
        },
      ],
      completed: [
        {
          id: 8103,
          workflowName: "wf-long-completed-unknown",
          branch: LONG_UNKNOWN_BRANCH,
          event: "merge_group",
          startedAt: LONG_DURATION_STARTED_AT,
          htmlUrl: runUrl("alpha-remote", 8103),
          conclusion: "success",
        },
      ],
      runners: {
        status: "available",
        items: [
          { name: LONG_RUNNER_NAME, online: true, busy: true, labels: ["self-hosted"] },
          { name: "fake-runner-offline-long-02", online: false, busy: false, labels: ["self-hosted"] },
        ],
      },
    },
  ];
}

const LineCheckSchema = z.object({
  found: z.boolean(),
  text: z.string(),
  lineCount: z.number(),
  clippedWithoutEllipsis: z.boolean(),
  isTruncated: z.boolean(),
  visibleChars: z.number(),
});

const BoxSchema = z.object({
  width: z.number(),
  height: z.number(),
});

const PageMetricsSchema = z.object({
  scrollWidth: z.number(),
  innerWidth: z.number(),
  smallButtons: z.array(
    z.object({
      label: z.string(),
      width: z.number(),
      height: z.number(),
    }),
  ),
  runnerLine: LineCheckSchema,
  selfHostedJobLine: LineCheckSchema,
  mergeQueueBranchLine: LineCheckSchema,
  unknownBranchLine: LineCheckSchema,
  projectHeadingLine: LineCheckSchema,
});

const ToolbarSizesSchema = z.object({
  filterBox: BoxSchema.nullable(),
  refreshBox: BoxSchema.nullable(),
});

async function auditToolbarSizes(page: Page, pageTestId: string): Promise<z.infer<typeof ToolbarSizesSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(`[data-testid="${pageTestId}"]`)});
    if (root === null) return { filterBox: null, refreshBox: null };
    const filter = root.querySelector('[data-testid="sidebar-project-filter"]');
    const refresh = Array.from(root.querySelectorAll("button")).find((btn) =>
      /^(?:\\u5237\\u65b0|Refresh)$/iu.test((btn.textContent ?? "").trim()),
    ) ?? null;
    const boxOf = (el) => {
      if (el === null) return null;
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    };
    return { filterBox: boxOf(filter), refreshBox: boxOf(refresh) };
  })()`);
  return ToolbarSizesSchema.parse(raw);
}

async function auditMobileCiPage(
  page: Page,
  locale: "zh-CN" | "en",
): Promise<z.infer<typeof PageMetricsSchema>> {
  await settleFrames(page);
  const selfHostedJobText =
    locale === "zh-CN" ? `自托管 · ${LONG_RUNNER_NAME}` : `Self-hosted · ${LONG_RUNNER_NAME}`;
  const mergeQueueText = locale === "zh-CN" ? "合并队列 · #1534" : "Merge queue · #1534";
  const raw: unknown = await page.evaluate(`(() => {
    const ciRoot = document.querySelector('[data-testid="sidebar-ci-page"]');
    const empty = { found: false, text: "", lineCount: 0, clippedWithoutEllipsis: false, isTruncated: false, visibleChars: 0 };
    if (ciRoot === null) {
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        smallButtons: [],
        runnerLine: empty,
        selfHostedJobLine: empty,
        mergeQueueBranchLine: empty,
        unknownBranchLine: empty,
        projectHeadingLine: empty,
      };
    }

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible";
    };

    const countLines = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = [];
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width < 1 || rect.height < 1) continue;
        if (!tops.some((t) => Math.abs(t - rect.top) < 2)) tops.push(rect.top);
      }
      return tops.length;
    };

    const estimateVisibleChars = (host, text) => {
      if (text.length === 0) return 0;
      const maxWidth = host.clientWidth;
      if (maxWidth <= 0) return 0;
      const style = getComputedStyle(host);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (ctx === null) return text.length;
      ctx.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
      const ellipsisW = ctx.measureText("…").width;
      const budget = Math.max(0, maxWidth - ellipsisW);
      let used = 0;
      let count = 0;
      for (const ch of Array.from(text)) {
        const w = ctx.measureText(ch).width;
        if (used + w > budget) break;
        used += w;
        count += 1;
      }
      return count;
    };

    const inspectTextEl = (el) => {
      if (el === null) return empty;
      const text = (el.textContent ?? "").replace(/\\s+/gu, " ").trim();
      const host = getComputedStyle(el).display === "inline" && el.parentElement !== null ? el.parentElement : el;
      const style = getComputedStyle(host);
      const isTruncated = host.scrollWidth > host.clientWidth + 1;
      const hasEllipsis = style.textOverflow === "ellipsis" && (style.overflowX === "hidden" || style.overflowX === "clip" || style.overflow === "hidden");
      const clippedWithoutEllipsis = isTruncated && !hasEllipsis;
      const visibleChars = isTruncated ? estimateVisibleChars(host, text) : Array.from(text).length;
      return {
        found: true,
        text,
        lineCount: countLines(el),
        clippedWithoutEllipsis,
        isTruncated,
        visibleChars,
      };
    };

    const findLeafByExact = (target) =>
      Array.from(ciRoot.querySelectorAll("*")).find(
        (el) => isVisible(el) && !el.classList.contains("sr-only") && el.childElementCount === 0 && (el.textContent ?? "").trim() === target,
      ) ?? null;

    const smallButtons = [];
    for (const el of Array.from(ciRoot.querySelectorAll('button, [role="button"], select'))) {
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < ${String(MIN_TAP_PX)} - 0.5 || r.height < ${String(MIN_TAP_PX)} - 0.5) {
        smallButtons.push({
          label: ((el.getAttribute("aria-label") ?? el.textContent) ?? "").trim(),
          width: r.width,
          height: r.height,
        });
      }
    }

    const runnerEl = findLeafByExact(${JSON.stringify(LONG_RUNNER_NAME)});
    const selfHostedJobEl = findLeafByExact(${JSON.stringify(selfHostedJobText)});
    const mergeQueueBranchEl = findLeafByExact(${JSON.stringify(mergeQueueText)});
    const unknownBranchEl = findLeafByExact(${JSON.stringify(LONG_UNKNOWN_BRANCH)});
    const projectHeadingEl = findLeafByExact(${JSON.stringify(LONG_PROJECT_NAME)});

    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      smallButtons,
      runnerLine: inspectTextEl(runnerEl),
      selfHostedJobLine: inspectTextEl(selfHostedJobEl),
      mergeQueueBranchLine: inspectTextEl(mergeQueueBranchEl),
      unknownBranchLine: inspectTextEl(unknownBranchEl),
      projectHeadingLine: inspectTextEl(projectHeadingEl),
    };
  })()`);
  return PageMetricsSchema.parse(raw);
}

describe("expected red before #2024 implementation", () => {
  it("390px 与 320px 触屏中英文：长标题、长机器名、长分支名与 1 小时 57 分钟时长下不折行无硬截断，CI 与工单页筛选/刷新均达到 44×44", async () => {
    await withU14CiBoard(
      (ids) => ({ kind: "ok", projects: buildLongNameProjects(ids) }),
      async ({ openMobile }) => {
        const page = await openMobile("zh-CN");
        await installEmptyIssuesRoute(page);
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByText(LONG_WORKFLOW_NAME).first().waitFor({ state: "visible", timeout: 8_000 });

        for (const locale of ["zh-CN", "en"] as const) {
          if (locale === "en") {
            await switchBoardLocale(page, { press: tapEntry });
            await ciPage.getByText("Merge queue · #1534").first().waitFor({ state: "visible", timeout: 8_000 });
          }

          for (const vp of VIEWPORTS) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
            const audit = await auditMobileCiPage(page, locale);
            const tag = `${locale} ${vp.name}`;

            for (const [label, line] of [
              ["长机器名", audit.runnerLine],
              ["自托管任务行", audit.selfHostedJobLine],
              ["合并队列分支行", audit.mergeQueueBranchLine],
              ["未识别 PR 号长分支名", audit.unknownBranchLine],
              ["长项目名", audit.projectHeadingLine],
            ] as const) {
              expect(line.found, `${tag} 应渲染${label}`).toBe(true);
              expect(line.lineCount, `${tag} ${label}应单行不折行`).toBe(1);
              expect(line.clippedWithoutEllipsis, `${tag} ${label}不许无省略号截断`).toBe(false);
              expect(line.visibleChars, `${tag} ${label}省略后至少剩 3 个字`).toBeGreaterThanOrEqual(3);
            }

            expect(audit.smallButtons, `${tag} CI 页全部按钮与筛选下拉框均应达到 44×44`).toEqual([]);
          }
        }

        await openBoardPage(page, "issues", { press: tapEntry, entryMs: null, pageMs: 8_000 });
        for (const locale of ["en", "zh-CN"] as const) {
          if (locale === "zh-CN") {
            await switchBoardLocale(page, { press: tapEntry });
            await page.getByTestId("sidebar-issues-page").getByRole("button", { name: /^刷新$/u }).first().waitFor({ state: "visible", timeout: 8_000 });
          }
          for (const vp of VIEWPORTS) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
            const sizes = await auditToolbarSizes(page, "sidebar-issues-page");
            const tag = `issues ${locale} ${vp.name}`;
            expect(sizes.filterBox?.height ?? 0, `${tag} 按项目筛选高度应 >= 44`).toBeGreaterThanOrEqual(MIN_TAP_PX - 0.5);
            expect(sizes.refreshBox?.width ?? 0, `${tag} 刷新宽度应 >= 44`).toBeGreaterThanOrEqual(MIN_TAP_PX - 0.5);
            expect(sizes.refreshBox?.height ?? 0, `${tag} 刷新高度应 >= 44`).toBeGreaterThanOrEqual(MIN_TAP_PX - 0.5);
          }
        }
      },
    );
  });

  it("390px 触屏报错重试按钮与筛选下拉框可点范围均应达到 44×44", async () => {
    await withU14CiBoard(
      (ids) => ({
        kind: "ok",
        projects: buildLongNameProjects(ids).map((p) => ({ ...p, error: "timeout" as const })),
      }),
      async ({ openMobile }) => {
        const page = await openMobile("zh-CN");
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByRole("button", { name: /重试/u }).first().waitFor({ state: "visible", timeout: 8_000 });

        const audit = await auditMobileCiPage(page, "zh-CN");
        expect(audit.smallButtons, "报错态重试按钮与筛选下拉框均应达到 44×44").toEqual([]);
      },
    );
  });

  it("电脑 1280px 宽度下 CI 页与工单页的筛选下拉框和刷新按钮保持原有紧凑高度不退步", async () => {
    await withU14CiBoard(
      (ids) => ({ kind: "ok", projects: buildLongNameProjects(ids) }),
      async ({ openDesktop }) => {
        const page = await openDesktop("zh-CN");
        await installEmptyIssuesRoute(page);
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByText(LONG_WORKFLOW_NAME).first().waitFor({ state: "visible", timeout: 8_000 });

        const ciSizes = await auditToolbarSizes(page, "sidebar-ci-page");
        expect(ciSizes.filterBox?.height ?? 99, "电脑端 CI 页按项目筛选保持紧凑高度 (< 44px)").toBeLessThan(MIN_TAP_PX);
        expect(ciSizes.refreshBox?.height ?? 99, "电脑端 CI 页刷新按钮保持紧凑高度 (< 44px)").toBeLessThan(MIN_TAP_PX);

        await openBoardPage(page, "issues", { entryMs: null, pageMs: 8_000 });
        const issuesSizes = await auditToolbarSizes(page, "sidebar-issues-page");
        expect(issuesSizes.filterBox?.height ?? 99, "电脑端工单页按项目筛选保持紧凑高度 (< 44px)").toBeLessThan(MIN_TAP_PX);
        expect(issuesSizes.refreshBox?.height ?? 99, "电脑端工单页刷新按钮保持紧凑高度 (< 44px)").toBeLessThan(MIN_TAP_PX);
      },
    );
  });
});

describe("guard tests that stay green", () => {
  it("守住：390px 与 320px 触屏长数据下页面不横向滚动", async () => {
    await withU14CiBoard(
      (ids) => ({ kind: "ok", projects: buildLongNameProjects(ids) }),
      async ({ openMobile }) => {
        const page = await openMobile("zh-CN");
        await openCiPage(page);
        const ciPage = page.getByTestId("sidebar-ci-page").filter({ visible: true }).first();
        await ciPage.getByText(LONG_WORKFLOW_NAME).first().waitFor({ state: "visible", timeout: 8_000 });

        for (const vp of VIEWPORTS) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          const audit = await auditMobileCiPage(page, "zh-CN");
          expect(audit.scrollWidth, `${vp.name} 页面不横向滚动`).toBeLessThanOrEqual(audit.innerWidth);
        }
      },
    );
  });
});

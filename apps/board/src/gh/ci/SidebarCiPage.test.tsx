// @vitest-environment happy-dom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  ALPHA_RUNNERS,
  ALPHA_RUNS,
  BETA_RUNS,
  FakeCiApi,
  deferred,
  makeCiProjects,
  makeCiProjectsAlphaTimeout,
  makeEmptyCiProjects,
  type FakeCiProject,
} from "../../testing/sidebar-tabs/sidebar-ci-test-data.ts";
import {
  buttonsNamed,
  isBefore,
  openCi,
  waitForRun,
} from "../../testing/sidebar-tabs/sidebar-ci-test-fixture.tsx";
import {
  ALPHA,
  ALPHA_ID,
  BETA_ID,
  chooseFilter,
  detailStage,
  setViewportWidth,
  textOf,
} from "../../testing/sidebar-tabs/sidebar-issues-test-fixture.tsx";

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

function collectCiPrefixedClassNames(root: HTMLElement): string[] {
  const found = new Set<string>();
  for (const el of [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))]) {
    for (const cls of Array.from(el.classList)) {
      if (cls.startsWith("ci-")) found.add(cls);
    }
  }
  return [...found].sort();
}

function readSubpageHeaderText(): string {
  const stage = detailStage();
  const header = stage?.querySelector<HTMLElement>(".main-subpage-view > header.detail-header") ?? null;
  return (header?.textContent ?? "").replace(/\s+/gu, " ").trim();
}

it("renders CI header project & runner summary only when ready, updating across locale toggle and project filter", async () => {
  const pending = deferred<readonly FakeCiProject[]>();
  const ci = new FakeCiApi([]);
  ci.reply = () => pending.promise;

  const { user, sidebar, page } = await openCi("zh-CN", ci);
  expect(readSubpageHeaderText()).not.toMatch(/个项目/u);

  pending.resolve(makeCiProjects());
  await waitForRun(page, ALPHA_RUNS.queued);
  await waitFor(() => {
    expect(readSubpageHeaderText()).toMatch(/2\s*个项目\s*·\s*3\s*台自托管机器/u);
  });

  const localeToggle = sidebar.querySelector<HTMLElement>('[data-testid="locale-toggle"]');
  if (localeToggle === null) throw new Error("missing locale-toggle");
  await user.click(localeToggle);
  await waitFor(() => {
    const headerText = readSubpageHeaderText();
    expect(headerText).toMatch(/\b2\s+projects\s*·\s*3\s+self-hosted\s+runners\b/u);
    expect(headerText).not.toMatch(/[\u4e00-\u9fff]/u);
  });

  await user.click(localeToggle);
  await waitFor(() => {
    expect(readSubpageHeaderText()).toMatch(/2\s*个项目\s*·\s*3\s*台自托管机器/u);
  });

  await chooseFilter(user, page, ALPHA);
  await waitFor(() => {
    expect(readSubpageHeaderText()).toMatch(/1\s*个项目\s*·\s*3\s*台自托管机器/u);
  });
});

it("places aggregated self-hosted runners below all project cards, hides runners block when empty, and emits zero ci-* classes", async () => {
  const ci = new FakeCiApi(makeCiProjects());
  const { user, page } = await openCi("zh-CN", ci);
  await waitForRun(page, BETA_RUNS.done);

  expect(collectCiPrefixedClassNames(page)).toEqual([]);

  const alphaCard = page.querySelector<HTMLElement>(`[data-testid="ci-project-${ALPHA_ID}"]`);
  const betaCard = page.querySelector<HTMLElement>(`[data-testid="ci-project-${BETA_ID}"]`);
  if (alphaCard === null || betaCard === null) throw new Error("missing project cards");

  expect(textOf(alphaCard)).not.toMatch(/正在跑|最近跑完|自托管机器/u);
  expect(textOf(betaCard)).not.toMatch(/正在跑|最近跑完|自托管机器/u);

  const headings = Array.from(page.querySelectorAll<HTMLElement>("h3")).filter(
    (h) => textOf(h) === "自托管机器",
  );
  expect(headings).toHaveLength(1);
  const runnersHeading = headings[0];
  if (runnersHeading === undefined) throw new Error("missing runners heading");
  expect(runnersHeading.closest('[data-testid^="ci-project-"]')).toBeNull();
  expect(isBefore(betaCard, runnersHeading)).toBe(true);
  expect(textOf(page)).toContain(ALPHA_RUNNERS.onlineBusy);

  ci.reply = () => makeEmptyCiProjects();
  const refreshBtn = buttonsNamed(page, /刷新/u)[0];
  if (refreshBtn === undefined) throw new Error("missing refresh button");
  await user.click(refreshBtn);
  await waitFor(() => {
    expect(readSubpageHeaderText()).toMatch(/2\s*个项目\s*·\s*0\s*台自托管机器/u);
  });
  expect(textOf(page)).not.toContain("自托管机器");
  expect(collectCiPrefixedClassNames(page)).toEqual([]);

  ci.reply = () => makeCiProjectsAlphaTimeout();
  await user.click(refreshBtn);
  await waitFor(() => {
    expect(page.querySelector('[role="alert"]')).not.toBeNull();
  });
  expect(collectCiPrefixedClassNames(page)).toEqual([]);
});

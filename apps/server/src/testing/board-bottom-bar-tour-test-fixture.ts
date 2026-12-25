import type { Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import { drawerBar, pageBar, settleMotion, tapIn, tapInMore } from "./board-bottom-bar-test-fixture.ts";

export async function openFromList(page: Page, kind: "agent" | "terminal"): Promise<void> {
  const list = page.getByTestId("project-list").filter({ visible: true });
  await expandCollapsedProjects(list);
  if (kind === "agent") {
    await list.getByText("ai-1", { exact: true }).tap();
    await page.getByTestId("conversation-view").waitFor({ state: "visible" });
  } else {
    const group = list.locator('[data-testid^="plain-terminals-toggle-"]');
    if ((await group.getAttribute("aria-expanded")) !== "true") await group.tap();
    await list.getByText("plain-shell", { exact: true }).tap();
    await page.getByTestId("terminal-screen-view").waitFor({ state: "visible" });
  }
  await settleMotion(page);
}

export async function showIssueRows(page: Page): Promise<Locator> {
  const issues = page.getByTestId("sidebar-issues-page").filter({ visible: true });
  const row = issues.getByRole("button", { name: /#1\b/u }).first();
  await issues.locator("h3 button").first().waitFor({ state: "visible" });
  const collapsed = issues.locator('h3 button[aria-expanded="false"]').first();
  if ((await collapsed.count()) > 0) await collapsed.tap();
  await row.waitFor({ state: "visible" });
  return row;
}

export async function openFirstIssue(page: Page): Promise<void> {
  await (await showIssueRows(page)).tap();
  await page.getByTestId("issue-detail-view").waitFor({ state: "visible" });
  await expect.poll(() => page.getByTestId("issue-detail-view").innerText()).toContain("Closing comment");
}

export const TOUR = [
  ["project-list", null],
  ["sidebar-issues-page", "issues-open-button"],
  ["issue-detail-view", null],
  ["sidebar-ci-page", "ci-open-button"],
  ["quota-page", "quota-open-button"],
  ["devices-view", "devices-open-button"],
  ["recent-errors-page", null],
] as const;

export type TourMark = (typeof TOUR)[number][0];

export async function goOnTour(page: Page, mark: string, entry: string | null): Promise<void> {
  if (mark === "issue-detail-view") await openFirstIssue(page);
  else if (mark === "recent-errors-page") {
    await tapIn(pageBar(page), "conversations-open-button");
    await page.getByTestId("recent-errors-open-button").tap();
  } else if (entry === "issues-open-button") {
    await tapIn(pageBar(page), entry);
    await showIssueRows(page);
  } else if (entry !== null) await tapInMore(pageBar(page), entry);
  await page.getByTestId(mark).filter({ visible: true }).first().waitFor({ state: "visible" });
  await settleMotion(page);
}

export async function openSubpageViaDrawer(page: Page, mark: TourMark): Promise<void> {
  if (mark === "project-list") {
    await page.getByTestId("project-list").filter({ visible: true }).first().waitFor({ state: "visible" });
    await settleMotion(page);
    return;
  }
  if (mark === "recent-errors-page") {
    await page.getByTestId("recent-errors-open-button").filter({ visible: true }).first().tap();
    await page.getByTestId("recent-errors-page").filter({ visible: true }).first().waitFor({ state: "visible" });
    await settleMotion(page);
    return;
  }
  await openFromList(page, "agent");
  await page.getByTestId("mobile-drawer-trigger").tap();
  await drawerBar(page).waitFor({ state: "visible" });
  if (mark === "sidebar-issues-page") {
    await tapIn(drawerBar(page), "issues-open-button");
    await showIssueRows(page);
  } else if (mark === "issue-detail-view") {
    await tapIn(drawerBar(page), "issues-open-button");
    await openFirstIssue(page);
  } else if (mark === "sidebar-ci-page") await tapInMore(drawerBar(page), "ci-open-button");
  else if (mark === "quota-page") await tapInMore(drawerBar(page), "quota-open-button");
  else await tapInMore(drawerBar(page), "devices-open-button");
  await page.getByTestId(mark).filter({ visible: true }).first().waitFor({ state: "visible" });
  await settleMotion(page);
}

import { join, resolve } from "node:path";
import {
  API_PREFIX, GetIssueOutputSchema, ISSUE_GROUP_KEYS, ListCiOutputSchema, ListIssuesOutputSchema, ListQuotaOutputSchema, ListRecentErrorsOutputSchema,
} from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { vi } from "vitest";
import { build as viteBuild, type Plugin } from "vite";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo, readAgents, withOtherGroupEnv } from "./project-other-group-test-fixture.ts";

// 底栏（#1345）真浏览器测试的夹具：
// - startBottomBarBoard：真后台加假终端，整份测试只起一次；工单、CI、额度、设备、出错记录的接口在浏览器里回假数据，都长到一屏放不下。
// - buildWiredPage：把底栏和抽屉的真组件单独打成一页，接上「总览」「编排」（看板里还没接），量四个按钮放满的样子。
// - measureBar / measurePopup / readPageEnd：按看得见的样子量，不认类名。

export const PHONE = { width: 390, height: 844 } as const;
export const DESKTOP = { width: 1280, height: 800 } as const;
const AI_COUNT = 24;
const ROW_COUNT = 40;
const NOW_ISO = new Date().toISOString();
const REPO_URL = `${["https", "://"].join("")}github.com/example-org/alpha`;
const ERROR_ID_DIGITS = 6;

const numbers = (count: number): readonly number[] => Array.from(Array.from({ length: count }).keys(), (index) => index + 1);

function issueSummary(number: number) {
  return { number, title: `Sample issue ${String(number)}`, url: `${REPO_URL}/issues/${String(number)}`, labels: [], updatedAt: NOW_ISO, closedAt: null, pullRequests: [], workGroups: [] };
}

function buildApiBodies(projectId: string): ReadonlyMap<string, unknown> {
  const window = { status: "measured", usedPct: 40, resetsAt: null };
  const issuesPath = `${API_PREFIX}/projects/${projectId}/issues`;
  return new Map<string, unknown>([
    [issuesPath, ListIssuesOutputSchema.parse({
      projectId, truncated: false,
      groups: ISSUE_GROUP_KEYS.map((key) => ({ key, issues: key === "in_progress" ? numbers(ROW_COUNT).map(issueSummary) : [] })),
    })],
    [`${issuesPath}/1`, GetIssueOutputSchema.parse({
      ...issueSummary(1), body: numbers(ROW_COUNT).map((n) => `Paragraph ${String(n)}`).join("\n\n"), comments: [{ author: "octo", createdAt: NOW_ISO, body: "Closing comment" }],
    })],
    [`${API_PREFIX}/ci`, ListCiOutputSchema.parse({
      projects: [{
        projectId, projectName: "alpha", owner: "example-org", repo: "alpha", inProgress: [], error: null,
        queued: numbers(ROW_COUNT).map((id) => ({ id, workflowName: "ci", branch: `branch-${String(id)}`, event: "push", startedAt: NOW_ISO, htmlUrl: `${REPO_URL}/actions/runs/${String(id)}`, jobs: [], jobsError: null })),
        completed: [], runners: { status: "available", items: [{ name: "runner-1", online: true, busy: false, labels: [] }] },
      }],
    })],
    [`${API_PREFIX}/quota`, ListQuotaOutputSchema.parse({
      providers: [{
        provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: NOW_ISO,
        accounts: numbers(ROW_COUNT / 2).map((n) => ({
          accountId: String(n), slotNumber: n, shortName: `slot-${String(n)}`, active: false, disabled: false, planLabel: null, fiveHour: window, sevenDay: window,
          extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: NOW_ISO, lastKnownAt: null, retryAt: null,
        })),
      }],
      fetchedAt: NOW_ISO, cacheTtlSeconds: 180, nextManualRefreshAt: null,
    })],
    [`${API_PREFIX}/devices`, {
      serverTime: NOW_ISO, currentDeviceId: null,
      devices: numbers(ROW_COUNT / 2).map((n) => ({ id: `dev:${String(n).padStart(16, "0")}`, name: `Device ${String(n)}`, pairedAt: NOW_ISO, lastUsedAt: NOW_ISO })),
    }],
    [`${API_PREFIX}/board/recent-errors`, ListRecentErrorsOutputSchema.parse({
      items: numbers(ROW_COUNT).map((n) => ({
        errorId: `E-${String(n).padStart(ERROR_ID_DIGITS, "0")}`, step: "issues.get", summary: `Sample failure ${String(n)}`, retryable: false, count: 1, firstSeenAt: NOW_ISO, lastSeenAt: NOW_ISO,
      })),
    })],
  ]);
}

export interface BottomBarBoard {
  readonly baseUrl: string;
  readonly openPhone: (locale?: string) => Promise<Page>;
  readonly openDesktop: () => Promise<Page>;
}

async function withBottomBarBoard(body: (board: BottomBarBoard) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    await withOtherGroupEnv({
      boardDistDir: tools.distDir,
      layout: (root) => {
        const cwd = makeRepo(join(root, "alpha"), `${REPO_URL}.git`);
        const ais = numbers(AI_COUNT).map((n) => ({ address: `t${String(n)}`, name: `ai-${String(n)}`, kind: "claude" as const, cwd, parent: null }));
        return [...ais, { address: "t90", name: "plain-shell", kind: "shell" as const, cwd, parent: null }];
      },
    }, async (env) => {
      const server = await env.boot();
      const projectId = await vi.waitFor(async () => {
        const found = (await readAgents(server)).groups.find((group) => group.kind === "remote_repo");
        if (found?.members.length !== AI_COUNT + 1) throw new Error("the backend has not listed every terminal yet");
        return found.id;
      }, { timeout: 6_000, interval: 40 });
      const bodies = buildApiBodies(projectId);
      const open = async (locale: string, viewport: { readonly width: number; readonly height: number }, hasTouch: boolean): Promise<Page> => {
        const page = await tools.openBoard(server, locale, { viewport, hasTouch });
        page.setDefaultTimeout(5_000);
        await page.route((url) => bodies.has(decodeURIComponent(url.pathname)), (route) =>
          route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(bodies.get(decodeURIComponent(new URL(route.request().url()).pathname))) }));
        return page;
      };
      await body({ baseUrl: server.baseUrl, openPhone: (locale = "zh-CN") => open(locale, PHONE, true), openDesktop: () => open("zh-CN", DESKTOP, false) });
    });
  });
}

/** 起一次后台，给整份测试用；close 时才收掉。 */
export async function startBottomBarBoard(): Promise<BottomBarBoard & { readonly close: () => Promise<void> }> {
  const ready = Promise.withResolvers<BottomBarBoard>();
  const release = Promise.withResolvers<undefined>();
  const finished = withBottomBarBoard(async (board) => {
    ready.resolve(board);
    await release.promise;
  });
  finished.catch(ready.reject);
  return { ...(await ready.promise), close: async () => { release.resolve(undefined); await finished; } };
}

const WIRED_ENTRY_ID = "virtual:bottom-bar-page";
const WIRED_ORIGIN = "http://localhost/";
const WIRED_SOURCE = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { BoardListDrawer } from "/src/agents/shell/BoardListDrawer.tsx";
import { SidebarBottomEntries } from "/src/agents/shell/SidebarBottomEntries.tsx";
import "/src/styles.css";
const root = createRoot(document.getElementById("root"));
const names = ["onOpenConversations", "onOpenOverview", "onOpenIssues", "onOpenCi", "onOpenQuota", "onOpenDevices", "onOpenRoles", "onToggleLocale"];
const actions = Object.fromEntries(names.map((name) => [name, () => undefined]));
const spots = {
  page: (props) => h("div", { className: "board-shell board-shell--detail-open" }, h("div", { style: { flex: 1 } }), h(SidebarBottomEntries, { layout: "phone", ...props })),
  drawer: (props) => h(BoardListDrawer, { open: true, onOpenChange: () => undefined, waitingAgentCount: 0, isDisconnected: false, ...props }, h("p", null, "list")),
  desktop: (props) => h("aside", { className: "board-sidebar", style: { width: 300 } }, h("div", { style: { flex: 1 } }), h(SidebarBottomEntries, { layout: "desktop", ...props })),
};
window.showBottomBar = (spot, props) => { root.render(h("div", { key: spot }, spots[spot]({ ...actions, ...props }))); };
`;

/** 打一次包（只留在内存里），返回「在这一页上打开它」。 */
export async function buildWiredPage(): Promise<(page: Page) => Promise<void>> {
  const resolved = `\0${WIRED_ENTRY_ID}`;
  const entry: Plugin = {
    name: "bottom-bar-page", enforce: "pre",
    resolveId: (id) => (id === WIRED_ENTRY_ID ? resolved : null), load: (id) => (id === resolved ? WIRED_SOURCE : null),
  };
  const built = await viteBuild({
    root: resolve(import.meta.dirname, "../../../board"), logLevel: "silent", plugins: [entry],
    build: { write: false, minify: false, copyPublicDir: false, rolldownOptions: { input: WIRED_ENTRY_ID } },
  });
  const files = (Array.isArray(built) ? built : [built]).flatMap((result) => ("output" in result ? result.output : []));
  const script = files.flatMap((file) => (file.type === "chunk" ? [file.code] : [])).join("\n");
  const styles = files.flatMap((file) => (file.type === "asset" && file.fileName.startsWith("assets/") && file.fileName.endsWith(".css") ? [String(file.source)] : [])).join("\n");
  const answers = new Map([
    ["/", ["text/html", `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/page.css"><div id="root"></div><script type="module" src="/page.js"></script>`]],
    ["/page.js", ["text/javascript", script]], ["/page.css", ["text/css", styles]],
  ]);
  return async (page) => {
    await page.route(`${WIRED_ORIGIN}**`, (route) => {
      const [contentType = "text/plain", body = ""] = answers.get(new URL(route.request().url()).pathname) ?? [];
      return route.fulfill({ status: 200, contentType: `${contentType}; charset=utf-8`, body });
    });
    await page.goto(WIRED_ORIGIN);
    await page.waitForFunction("window.showBottomBar !== undefined");
  };
}

export async function showWiredBar(page: Page, spot: "page" | "drawer" | "desktop", props: { readonly locale: string; readonly activeEntry: string }): Promise<void> {
  await page.evaluate(`window.showBottomBar(${JSON.stringify(spot)}, ${JSON.stringify(props)})`);
  await settleMotion(page);
}

/** 等一下子放完的动画（抽屉滑出、弹层升起）；一直转的不等。 */
export async function settleMotion(page: Page): Promise<void> {
  await settleFrames(page);
  await page.evaluate(`Promise.allSettled(document.getAnimations()
    .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)).map((a) => a.finished)).then(() => null)`);
  await settleFrames(page);
}

const DRAWER = '[data-testid="mobile-drawer-content"]';
const BAR = '[data-testid="sidebar-bottom-entries"]';
export const BARS = { page: `${BAR}:not(${DRAWER} *)`, drawer: `${DRAWER} ${BAR}` } as const;
/** 页面里那条底栏（抽屉里的不算）；抽屉里那条用 drawerBar。 */
export const pageBar = (page: Page): Locator => page.locator(BARS.page).filter({ visible: true });
export const drawerBar = (page: Page): Locator => page.locator(BARS.drawer).filter({ visible: true });
export const popupOf = (page: Page): Locator => page.getByTestId("more-menu-popup");

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const ButtonSchema = z.object({
  id: z.string(), text: z.string(), color: z.string(), lit: z.boolean(), box: BoxSchema, icon: BoxSchema, label: BoxSchema, lines: z.number(), clipped: z.boolean(),
});
const BarSchema = z.object({ box: BoxSchema, buttons: z.array(ButtonSchema), viewportWidth: z.number(), viewportHeight: z.number(), pageOverflow: z.number() });
export type MeasuredBar = z.infer<typeof BarSchema>;

// 页面里用的：盒子、一个元素里全部文字占的框、字排了几行、有没有被哪一层截掉。
const IN_PAGE_HELPERS = `
  const boxOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
  const textNodes = (el, exclude = null) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const found = [];
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (exclude !== null && exclude.contains(node)) continue;
      if (node.data.trim() !== "" && node.parentElement.checkVisibility()) found.push(node);
    }
    return found;
  };
  const rangeOf = (from, to) => { const range = document.createRange(); range.setStartBefore(from); range.setEndAfter(to); return range; };
  const textInfo = (el, exclude = null) => {
    const nodes = textNodes(el, exclude);
    if (nodes.length === 0) throw new Error("no visible text in " + el.outerHTML.slice(0, 120));
    const range = rangeOf(nodes[0], nodes[nodes.length - 1]);
    const rects = nodes.flatMap((node) => [...rangeOf(node, node).getClientRects()]).filter((r) => r.width > 0);
    const own = el.getBoundingClientRect();
    const box = range.getBoundingClientRect();
    const cut = nodes.some((node) => {
      for (let host = node.parentElement; host !== null; host = host === el ? null : host.parentElement) {
        if (getComputedStyle(host).overflowX !== "visible" && host.scrollWidth > host.clientWidth + 1) return true;
      }
      return false;
    });
    return { box: boxOf(box), lines: new Set(rects.map((r) => Math.round(r.top))).size, clipped: cut || box.left < own.left - 0.5 || box.right > own.right + 0.5 };
  };
`;

export async function measureBar(page: Page, spot: keyof typeof BARS): Promise<MeasuredBar> {
  await page.locator(BARS[spot]).filter({ visible: true }).waitFor({ state: "visible" });
  await settleMotion(page);
  return BarSchema.parse(await page.evaluate(`((selector) => {
    ${IN_PAGE_HELPERS}
    const nav = [...document.querySelectorAll(selector)].find((el) => el.checkVisibility());
    const buttons = [...nav.querySelectorAll("button")].map((el) => {
      // Count badge is positioned separately from the main label; keep checking clipping against the button box.
      const badge = el.querySelector('[data-testid$="-waiting-badge"]');
      const label = textInfo(el, badge);
      const icon = el.querySelector("svg");
      if (icon === null) throw new Error("no icon in " + el.dataset.testid);
      return { id: el.dataset.testid, text: el.textContent.trim(), color: getComputedStyle(icon).color, lit: el.getAttribute("aria-pressed") === "true",
        box: boxOf(el.getBoundingClientRect()), icon: boxOf(icon.getBoundingClientRect()), label: label.box, lines: label.lines, clipped: label.clipped };
    });
    return { box: boxOf(nav.getBoundingClientRect()), buttons, viewportWidth: innerWidth, viewportHeight: innerHeight,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  })(${JSON.stringify(BARS[spot])})`));
}

const PopupSchema = z.object({
  box: BoxSchema, rows: z.array(z.object({ id: z.string(), box: BoxSchema, lines: z.number(), clipped: z.boolean() })), separatorTop: z.number(),
  title: z.object({ text: z.string(), bottom: z.number() }).nullable(), backdrop: z.object({ box: BoxSchema, color: z.string() }).nullable(),
  coverage: z.array(z.string()),
});
export type MeasuredPopup = z.infer<typeof PopupSchema>;

export async function measurePopup(page: Page): Promise<MeasuredPopup> {
  await popupOf(page).waitFor({ state: "visible" });
  await settleMotion(page);
  return PopupSchema.parse(await page.evaluate(`(() => {
    ${IN_PAGE_HELPERS}
    const popup = document.querySelector('[data-testid="more-menu-popup"]');
    const rows = [...popup.querySelectorAll('[role="menuitem"]')].map((el) => {
      const text = textInfo(el);
      return { id: el.dataset.testid, box: boxOf(el.getBoundingClientRect()), lines: text.lines, clipped: text.clipped };
    });
    const firstRow = popup.querySelector('[role="menuitem"]');
    const above = textNodes(popup).filter((node) => (node.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !firstRow.contains(node));
    const title = above.length === 0 ? null : { text: above.map((node) => node.data.trim()).join(""), bottom: rangeOf(above[0], above[above.length - 1]).getBoundingClientRect().bottom };
    const shade = document.querySelector('[data-testid="more-menu-backdrop"]');
    const backdrop = shade === null || !shade.checkVisibility() ? null : { box: boxOf(shade.getBoundingClientRect()), color: getComputedStyle(shade).backgroundColor };
    // What a finger would hit across the screen: the layer itself, the shade behind it, or something else that shows through.
    const steps = [0.02, 0.25, 0.5, 0.75, 0.98];
    const coverage = [...new Set(steps.flatMap((x) => steps.map((y) => {
      const hit = document.elementFromPoint(innerWidth * x, innerHeight * y);
      return popup.contains(hit) ? "popup" : shade !== null && shade.contains(hit) ? "backdrop" : "page";
    })))].sort();
    return { box: boxOf(popup.getBoundingClientRect()), rows, separatorTop: popup.querySelector('[role="separator"]').getBoundingClientRect().top, title, backdrop, coverage };
  })()`));
}

const PageEndSchema = z.object({ scrolled: z.boolean(), text: z.string(), textBottom: z.number(), textUncovered: z.boolean(), barTop: z.number() });

/** 把这一页能滚的都滚到底，看最后一段字：在哪、有没有被别的东西盖住，以及底栏的顶边在哪。 */
export async function readPageEnd(page: Page, rootTestId: string): Promise<z.infer<typeof PageEndSchema>> {
  const root = page.getByTestId(rootTestId).filter({ visible: true }).first();
  await root.waitFor({ state: "visible" });
  await settleMotion(page);
  await pageBar(page).waitFor({ state: "visible" });
  return PageEndSchema.parse(await page.evaluate(`((rootId) => {
    ${IN_PAGE_HELPERS}
    const root = [...document.querySelectorAll('[data-testid="' + rootId + '"]')].find((el) => el.checkVisibility());
    const around = [];
    for (let el = root; el !== null; el = el.parentElement) around.push(el);
    const scrollers = [...around, ...root.querySelectorAll("*")].filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    window.scrollTo(0, document.documentElement.scrollHeight);
    const last = textNodes(root).map((node) => ({ node, rect: rangeOf(node, node).getBoundingClientRect() })).reduce((a, b) => (b.rect.bottom >= a.rect.bottom ? b : a));
    const hit = document.elementFromPoint(last.rect.left + last.rect.width / 2, last.rect.top + last.rect.height / 2);
    return { scrolled: scrollers.some((el) => el.scrollTop > 0) || window.scrollY > 0, text: last.node.data, textBottom: last.rect.bottom,
      textUncovered: hit !== null && last.node.parentElement.contains(hit), barTop: document.querySelector('${BARS.page}').getBoundingClientRect().top };
  })(${JSON.stringify(rootTestId)})`));
}

export async function tapIn(scope: Locator, testId: string): Promise<void> {
  await scope.getByTestId(testId).tap();
  await settleMotion(scope.page());
}

/** 在一条底栏里点开「更多」，再点里面的一项，等它收起。 */
export async function tapInMore(bar: Locator, testId: string): Promise<void> {
  const page = bar.page();
  await tapIn(bar, "more-open-button");
  await tapIn(popupOf(page), testId);
  await popupOf(page).waitFor({ state: "detached" });
  await settleMotion(page);
}

/** 一条底栏上各按钮的叫法，空白并成一个；「总览」上另带的件数不算。 */
export async function readBarLabels(bar: Locator): Promise<readonly string[]> {
  const buttons = await bar.locator("button").filter({ visible: true }).all();
  return Promise.all(buttons.map(async (button) => {
    const badges = await button.locator('[data-testid$="-waiting-badge"]').allTextContents();
    const text = badges.reduce((left, badge) => left.replace(badge, ""), (await button.textContent()) ?? "");
    return text.replace(/\s+/gu, " ").trim();
  }));
}

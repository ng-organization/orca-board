// @vitest-environment happy-dom
import { ProjectIdSchema } from "@orca-board/contract";
import { zhCnMessages } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  accessibleNameOf, allReady, apiFor, breakLocalStorage, cardOf, expandedOf, expectedGroups, githubTimeout, groupsIn,
  headerCounts, isHidden, issuesPage, labelOrder, neverAnswers, nonZero, numberOf, ok, panelOf, restoreLocalStorage,
  storageSnapshot, toggleOf, visibleText, waitForSummary, type CollapseSpec, type Counts,
} from "./issues-collapse-test-fixture.tsx";

// #930 验收测试（照决定第 104 条）组件层：「全部项目」视图下每个项目默认折起，标题行带各组单数。
// 三个项目：订单中心 等你定 2 · 在做 1 · 已开 PR 0 · 没开始 3 · 最近 7 天关掉 1；文档站 五组全 0；同步服务 只有已开 PR 2。

function spec(id: string, name: string, counts: Counts, base: number): CollapseSpec {
  return {
    id: ProjectIdSchema.parse(id), name, counts, base,
    titleOf: (gi, i) => `${name} 第 ${String(gi + 1)} 组第 ${String(i + 1)} 张：长标题 internationalization-and-localization，含全角标点！`,
  };
}

const ORDERS = spec("repo:aaaaaaaaaaaaaaaa", "订单中心（Orders）", [2, 1, 0, 3, 1], 1_000);
const DOCS = spec("repo:bbbbbbbbbbbbbbbb", "文档站 docs-site", [0, 0, 0, 0, 0], 2_000);
const SYNC = spec("repo:cccccccccccccccc", "同步服务 sync-svc", [0, 0, 2, 0, 0], 3_000);
const SPECS: readonly CollapseSpec[] = [ORDERS, DOCS, SYNC];
const RETRY = new RegExp(`^\\s*${zhCnMessages["board.ci_retry"]}`, "u");
const CORRUPT_VALUES = ["{not json", "[\"repo:", "42", "null", "{\"repo:cccccccccccccccc\":", "\u0000garbage"] as const;

afterEach(() => {
  cleanup();
  restoreLocalStorage();
  vi.restoreAllMocks();
});

async function renderAllReady(specs: readonly CollapseSpec[] = SPECS): Promise<ReturnType<typeof render>> {
  const view = render(issuesPage({ api: allReady(specs), specs }));
  await waitForSummary(ORDERS);
  return view;
}

const expectAllCollapsed = (message: string): void => {
  expect(SPECS.map((item) => expandedOf(item)), message).toEqual(["false", "false", "false"]);
};

it("「全部项目」下每个项目默认折起：标题行是原生 button，aria-expanded=false，aria-controls 指向的内容看不见，单不露出来", async () => {
  await renderAllReady();
  for (const item of SPECS) {
    const toggle = toggleOf(item);
    expect(toggle.tagName, `「${item.name}」标题行是原生按钮`).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded"), `「${item.name}」默认折起`).toBe("false");
    expect(toggle.getAttribute("aria-controls") ?? "", `「${item.name}」带 aria-controls`).not.toBe("");
    expect(isHidden(panelOf(item)), `「${item.name}」折起时 aria-controls 指向的内容看不见`).toBe(true);
  }
  expect(isHidden(screen.queryByText(ORDERS.titleOf(0, 0))), "折起时看不见项目里的单").toBe(true);
});

it("标题行在项目名后按固定五组顺序只列非零组；读屏名含项目名和各组数目", async () => {
  await renderAllReady();
  await waitForSummary(SYNC);
  for (const item of [ORDERS, SYNC]) {
    const text = toggleOf(item).textContent;
    const order = labelOrder(text);
    expect(order, `「${item.name}」组名按固定顺序、0 组不出现（实际：${text}）`).toEqual(Object.keys(nonZero(item)));
    expect(text.indexOf(item.name), "项目名在前、各组单数在后").toBeLessThan(text.indexOf(order[0] ?? "\u0000"));
    const name = accessibleNameOf(toggleOf(item));
    expect(name, "读屏名含项目名").toContain(item.name);
    expect(headerCounts(name), `读屏名含各非零组的「组名 数目」（实际：${name}）`).toEqual(nonZero(item));
  }
});

it("五组全为 0 的项目，标题行给一句简短说明，不显示一堆 0", async () => {
  await renderAllReady();
  const rest = (): string => toggleOf(DOCS).textContent.replace(DOCS.name, "").trim();
  await waitFor(() => { expect(rest()).not.toMatch(/读取|加载|载入/u); });
  expect(labelOrder(toggleOf(DOCS).textContent), "全 0 时不列组名").toEqual([]);
  expect(rest(), "全 0 时有一句说明").not.toBe("");
  expect(rest().length, `说明要简短（实际：${rest()}）`).toBeLessThanOrEqual(20);
  expect((rest().match(/0/gu) ?? []).length, `不显示一堆 0（实际：${rest()}）`).toBeLessThanOrEqual(1);
});

it("点标题行展开、再点折起：aria-expanded 跟着变；展开后五组列全（0 组留组名和 0），数目与条数跟标题行一致", async () => {
  const user = userEvent.setup();
  await renderAllReady();
  const header = headerCounts(toggleOf(ORDERS).textContent);
  await user.click(toggleOf(ORDERS));
  expect(expandedOf(ORDERS), "点一下展开").toBe("true");
  expect(isHidden(panelOf(ORDERS)), "展开后内容看得见").toBe(false);
  const groups = groupsIn(panelOf(ORDERS));
  expect(groups, "五组列全，组名旁的数目等于条数").toEqual(expectedGroups(ORDERS));
  expect(Object.fromEntries(groups.filter((g) => g.count > 0).map((g) => [g.label, g.rows])), "标题行数目和展开后条数一致").toEqual(header);
  expect([expandedOf(DOCS), expandedOf(SYNC)], "别的项目不跟着展开").toEqual(["false", "false"]);
  await user.click(toggleOf(ORDERS));
  expect(expandedOf(ORDERS), "再点一下折起").toBe("false");
  expect(isHidden(panelOf(ORDERS)), "折起后内容看不见").toBe(true);
});

it("键盘可操作：焦点在标题行时 Enter、Space 展开和折起，焦点留在标题行", async () => {
  const user = userEvent.setup();
  await renderAllReady();
  toggleOf(ORDERS).focus();
  await user.keyboard("{Enter}");
  expect(expandedOf(ORDERS), "Enter 展开").toBe("true");
  expect(document.activeElement, "展开后焦点还在标题行").toBe(toggleOf(ORDERS));
  await user.keyboard(" ");
  expect(expandedOf(ORDERS), "Space 折起").toBe("false");
  await user.keyboard(" ");
  expect(expandedOf(ORDERS), "Space 展开").toBe("true");
  await user.keyboard("{Enter}");
  expect(expandedOf(ORDERS), "Enter 折起").toBe("false");
});

it("展开状态按设备按项目号记住：重新挂载（等于刷新）后保持；清掉 localStorage 就回到默认，放回去又恢复", async () => {
  const user = userEvent.setup();
  const first = await renderAllReady();
  const before = storageSnapshot();
  await user.click(toggleOf(SYNC));
  await user.click(toggleOf(ORDERS));
  await user.click(toggleOf(ORDERS));
  const saved = storageSnapshot();
  expect(saved, "展开状态写进了 localStorage").not.toEqual(before);
  first.unmount();
  const second = await renderAllReady([...SPECS].reverse());
  await waitFor(() => { expect(expandedOf(SYNC), "重新挂载（项目换了顺序）后同步服务仍展开").toBe("true"); });
  expect([expandedOf(ORDERS), expandedOf(DOCS)], "展开又折起的、没动过的都折起").toEqual(["false", "false"]);
  second.unmount();
  globalThis.localStorage.clear();
  const third = await renderAllReady();
  expectAllCollapsed("清掉 localStorage 后回到默认全部折起（状态确实存在 localStorage 里）");
  third.unmount();
  for (const [key, value] of Object.entries(saved)) globalThis.localStorage.setItem(key, value);
  await renderAllReady();
  await waitFor(() => { expect(expandedOf(SYNC), "放回 localStorage 的内容后同步服务又展开").toBe("true"); });
});

for (const kind of ["getter", "methods"] as const) {
  it(`localStorage 不可用（${kind === "getter" ? "一取就抛 SecurityError" : "getItem / setItem 都抛错"}）时照样默认折起、不报错，能正常点开折起`, async () => {
    const user = userEvent.setup();
    const errors = vi.spyOn(console, "error");
    breakLocalStorage(kind);
    await renderAllReady();
    expectAllCollapsed("默认全部折起");
    await user.click(toggleOf(ORDERS));
    expect(expandedOf(ORDERS), "照样能点开").toBe("true");
    expect(groupsIn(panelOf(ORDERS)), "点开后内容正常").toEqual(expectedGroups(ORDERS));
    await user.click(toggleOf(ORDERS));
    expect(expandedOf(ORDERS), "照样能折起").toBe("false");
    expect(screen.queryAllByRole("alert"), "页面上不出错误提示").toEqual([]);
    expect(errors.mock.calls.flat().map(String).join("\n"), "控制台不报存储错误").not.toMatch(/SecurityError|localStorage blocked/u);
  });
}

it("localStorage 里的内容损坏时照样默认全部折起、不报错，能正常点开", async () => {
  const user = userEvent.setup();
  const before = storageSnapshot();
  const first = await renderAllReady();
  await user.click(toggleOf(SYNC));
  const written = Object.keys(storageSnapshot()).filter((key) => storageSnapshot()[key] !== before[key]);
  expect(written.length, "前提：展开状态写进了 localStorage").toBeGreaterThan(0);
  first.unmount();
  for (const garbage of CORRUPT_VALUES) {
    for (const key of written) globalThis.localStorage.setItem(key, garbage);
    const view = await renderAllReady();
    expectAllCollapsed(`内容是 ${JSON.stringify(garbage)} 时默认全部折起`);
    await user.click(toggleOf(ORDERS));
    expect(expandedOf(ORDERS), `内容是 ${JSON.stringify(garbage)} 时照样能点开`).toBe("true");
    view.unmount();
  }
});

it("筛选只选一个项目时直接展开：不显示项目标题行和折叠按钮，五组直接列出", async () => {
  render(issuesPage({ api: allReady([ORDERS]), specs: [ORDERS], selectedProjectId: ORDERS.id }));
  await screen.findByText(ORDERS.titleOf(0, 0));
  expect(screen.queryAllByRole("heading", { level: 3 }), "单项目时不显示项目标题").toEqual([]);
  expect(document.querySelectorAll("button[aria-expanded]").length, "单项目时没有折叠按钮").toBe(0);
  expect(groupsIn(screen.getByTestId("sidebar-issues-page")), "五组直接列出，数目与条数一致").toEqual(expectedGroups(ORDERS));
});

it("项目还在读取时，折起状态下标题行就看得出在加载", async () => {
  render(issuesPage({ api: apiFor(new Map([[ORDERS.id, neverAnswers], [DOCS.id, ok(DOCS)], [SYNC.id, ok(SYNC)]])), specs: SPECS }));
  await waitForSummary(SYNC);
  expect(expandedOf(ORDERS), "读取中的项目仍折起").toBe("false");
  expect(visibleText(cardOf(ORDERS)), "折起时看得见加载中").toMatch(/读取|加载|载入/u);
});

it("读取失败时折起状态下标题行看得出、带「重试」（不嵌套在折叠按钮里）；点重试只重读这个项目、不误触展开", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  let ordersFails = true;
  const answers = new Map([[ORDERS.id, () => (ordersFails ? githubTimeout() : ok(ORDERS)())], [DOCS.id, ok(DOCS)], [SYNC.id, ok(SYNC)]]);
  render(issuesPage({ api: apiFor(answers, calls), specs: SPECS }));
  const retry = await within(cardOf(ORDERS)).findByRole("button", { name: RETRY });
  expect(expandedOf(ORDERS), "读取失败的项目仍折起").toBe("false");
  expect(toggleOf(ORDERS).contains(retry), "重试按钮不在折叠按钮里面").toBe(false);
  expect(retry.parentElement?.closest("button") ?? null, "重试按钮不嵌套在任何按钮里").toBeNull();
  expect(visibleText(cardOf(ORDERS)), "折起时就看得出读取失败").toMatch(/失败|超时|出错|错误/u);
  await waitForSummary(SYNC);
  const callsOf = (item: CollapseSpec): number => calls.filter((path) => path.includes(item.id)).length;
  const [ordersBefore, syncBefore] = [callsOf(ORDERS), callsOf(SYNC)];
  ordersFails = false;
  await user.click(retry);
  await waitForSummary(ORDERS);
  expect(expandedOf(ORDERS), "点重试不会顺带展开").toBe("false");
  expect(callsOf(ORDERS), "重试重新读了这个项目").toBe(ordersBefore + 1);
  expect(callsOf(SYNC), "重试不重读好好的项目").toBe(syncBefore);
});

it("从别处直接打开某张单（传入 selectedIssue）时，它所在的项目自动展开并标出这张单；换成别的项目的单也一样", async () => {
  const api = allReady(SPECS);
  const view = render(issuesPage({ api, specs: SPECS, selectedIssue: { projectId: SYNC.id, number: numberOf(SYNC, 2, 1) } }));
  await waitFor(() => { expect(expandedOf(SYNC), "这张单所在的项目自动展开").toBe("true"); });
  const row = await within(cardOf(SYNC)).findByText(SYNC.titleOf(2, 1));
  expect(row.closest('[aria-current="true"]'), "这张单标成选中").not.toBeNull();
  expect(isHidden(row), "这张单看得见").toBe(false);
  expect(expandedOf(ORDERS), "别的项目仍折起").toBe("false");
  view.rerender(issuesPage({ api, specs: SPECS, selectedIssue: { projectId: ORDERS.id, number: numberOf(ORDERS, 3, 2) } }));
  await waitFor(() => { expect(expandedOf(ORDERS), "换成订单中心的单后它自动展开").toBe("true"); });
  const next = within(cardOf(ORDERS)).getByText(ORDERS.titleOf(3, 2));
  expect(next.closest('[aria-current="true"]'), "新打开的单标成选中").not.toBeNull();
});

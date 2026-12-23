// @vitest-environment happy-dom
// 验收测试：#944「看板读写浏览器存储统一走安全模块，存储被禁时不报错」验收第 1 条：
// 存储被禁时：切回页面有新版本能照常换新；语言、工单页展开状态等照默认工作，不报错。
// 「存储被禁」测两种：一取 window.localStorage / sessionStorage 就抛 SecurityError；取得到但 getItem / setItem / removeItem 都抛。
// 两种存储同时被禁。整页挂 BoardApp 时故意不传 onReload，刷新必须走看板自己的默认做法；用 window.location.reload 的计数替身观察。
// 只看外面看得到的：是否刷新、页面语言（<html lang>）、折叠按钮的 aria-expanded、页面上的错误提示、控制台与未捕获的 SecurityError。
import { ProjectIdSchema } from "@orca-board/contract";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import {
  allReady, expandedOf, expectedGroups, groupsIn, issuesPage, panelOf, toggleOf, waitForSummary, type CollapseSpec,
} from "../../gh/issues/issues-collapse-test-fixture.tsx";
import {
  build, flushAsync, foregroundAndSettle, installHealthStub, openCoderConversation, resetBrowserState, waitForBaseline,
} from "./foreground-version-update-test-fixture.tsx";
import {
  UpgradableEventStream, backgroundWhile, blockBrowserStorages, mountBoardWithoutReloadProp, restoreBrowserStorages,
  setNavigatorLanguage, stubPageReload, watchUncaughtErrors, type BlockMode, type ErrorWatch,
} from "./storage-blocked-test-fixture.tsx";
import { switchBoardLocale, waitForBoardEntries } from "../sidebar-tabs/open-board-page-test-fixture.ts";

const BLOCK_MODES: ReadonlyArray<{ readonly mode: BlockMode; readonly label: string }> = [
  { mode: "getter-throws", label: "一取 localStorage / sessionStorage 就抛 SecurityError" },
  { mode: "methods-throw", label: "getItem / setItem / removeItem 都抛 SecurityError" },
];

function issueSpec(id: string, name: string, counts: CollapseSpec["counts"], base: number): CollapseSpec {
  return { id: ProjectIdSchema.parse(id), name, counts, base, titleOf: (gi, i) => `${name} 第 ${String(gi + 1)} 组第 ${String(i + 1)} 张` };
}

const ORDERS = issueSpec("repo:aaaaaaaaaaaaaaaa", "订单中心", [2, 1, 0, 3, 1], 1_000);
const SYNC = issueSpec("repo:cccccccccccccccc", "同步服务", [0, 0, 2, 0, 0], 3_000);

let watch: ErrorWatch | undefined;

function storageErrors(): readonly string[] {
  if (watch === undefined) throw new Error("error watch not started");
  return watch.securityErrors();
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
  setNavigatorLanguage("en-US");
  watch = watchUncaughtErrors();
});

afterEach(() => {
  cleanup();
  watch?.stop();
  watch = undefined;
  restoreBrowserStorages();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(BLOCK_MODES)(
  "验收 1（复现）：存储被禁（$label）时，后台期间服务端换了新版本、切回页面重连收到 426 版本不一致 → 照常刷新换新，不报 SecurityError",
  async ({ mode }) => {
    blockBrowserStorages(mode);
    const reload = stubPageReload();
    const health = installHealthStub(build("b1"));
    const events = new UpgradableEventStream();
    mountBoardWithoutReloadProp(events.adapter);
    await openCoderConversation();
    await waitForBaseline(health);

    await backgroundWhile(() => { events.upgradeServer(); });
    await flushAsync();

    await waitFor(() => { expect(reload, "看板必须刷新去换新版本").toHaveBeenCalled(); });
    expect(storageErrors(), "不出现未捕获或打到控制台的 SecurityError").toEqual([]);
  },
);

it.each(BLOCK_MODES)(
  "验收 1：存储被禁（$label）时，切回页面 /health 拿到新的构建版本 → 照常自动刷新换新，不报 SecurityError",
  async ({ mode }) => {
    blockBrowserStorages(mode);
    const reload = stubPageReload();
    const health = installHealthStub(build("b1"));
    mountBoardWithoutReloadProp(new UpgradableEventStream().adapter);
    await openCoderConversation();
    await waitForBaseline(health);

    await foregroundAndSettle(health, build("b2"));

    await waitFor(() => { expect(reload, "看板必须刷新去换新版本").toHaveBeenCalledTimes(1); });
    expect(storageErrors(), "不出现未捕获或打到控制台的 SecurityError").toEqual([]);
  },
);

it.each(BLOCK_MODES)(
  "验收 1：存储被禁（$label）时，看板语言照默认跟随浏览器语言；点切换语言照常来回切换，不报错",
  async ({ mode }) => {
    blockBrowserStorages(mode);
    setNavigatorLanguage("en-US");
    installHealthStub(build("b1"));
    mountBoardWithoutReloadProp(new UpgradableEventStream().adapter);
    await waitForBoardEntries();
    await flushAsync();
    expect(document.documentElement.lang, "浏览器语言是英文 → 看板默认英文").toBe("en");

    await switchBoardLocale((el) => fireEvent.click(el));
    await waitFor(() => { expect(document.documentElement.lang, "点一下切到中文").toBe("zh-CN"); });
    await switchBoardLocale((el) => fireEvent.click(el));
    await waitFor(() => { expect(document.documentElement.lang, "再点一下切回英文").toBe("en"); });

    expect(screen.queryByTestId("error-banner"), "页面上不出错误提示").toBeNull();
    expect(storageErrors(), "不出现未捕获或打到控制台的 SecurityError").toEqual([]);
  },
);

it.each(BLOCK_MODES)(
  "验收 1：存储被禁（$label）时，按默认参数挂看板（凭据也存不进浏览器存储）→ 照常出配对页、语言照默认，不报错",
  async ({ mode }) => {
    blockBrowserStorages(mode);
    setNavigatorLanguage("zh-CN");
    installHealthStub(build("b1"));
    render(<BoardApp />);
    await screen.findByTestId("locale-toggle");
    await flushAsync();
    expect(document.documentElement.lang, "浏览器语言是中文 → 看板默认中文").toBe("zh-CN");
    expect(storageErrors(), "不出现未捕获或打到控制台的 SecurityError").toEqual([]);
  },
);

it.each(BLOCK_MODES)(
  "验收 1：存储被禁（$label）时，工单页各项目照默认折起，点开、折起照常，不报错",
  async ({ mode }) => {
    blockBrowserStorages(mode);
    render(issuesPage({ api: allReady([ORDERS, SYNC]), specs: [ORDERS, SYNC] }));
    await waitForSummary(ORDERS);
    expect([expandedOf(ORDERS), expandedOf(SYNC)], "默认全部折起").toEqual(["false", "false"]);

    fireEvent.click(toggleOf(ORDERS));
    await waitFor(() => { expect(expandedOf(ORDERS), "照样能点开").toBe("true"); });
    expect(groupsIn(panelOf(ORDERS)), "点开后内容正常").toEqual(expectedGroups(ORDERS));
    fireEvent.click(toggleOf(ORDERS));
    await waitFor(() => { expect(expandedOf(ORDERS), "照样能折起").toBe("false"); });

    expect(screen.queryAllByRole("alert"), "页面上不出错误提示").toEqual([]);
    expect(storageErrors(), "不出现未捕获或打到控制台的 SecurityError").toEqual([]);
  },
);

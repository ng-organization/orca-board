import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  expandAllCollapsed,
  readSidebarTree,
  rootOf,
  under,
  withTreeBoard,
  type SidebarTree,
  type TreeTerminal,
} from "./board-terminal-tree-test-fixture.ts";

// #352 验收第 1–5 条：在真浏览器里打开看板，量左栏（选中一项后出现的 aside.board-sidebar）里「谁开了谁」的树。
// 快照从 herdr-core 记录这一层造（终端记录带 `parent` 和 `labels`），后台（#351）和看板两半一起测。
// 找行、层级、标签、收起开关的约定写在 board-terminal-tree-test-fixture.ts 开头。
//
// 造的快照（本机 m1，两个项目 alpha-repo、beta-repo）：
//   t1 AI   alpha  无父            role=planner group=squad-a
//   t2 AI   alpha  父 t1           role=coder
//   t3 AI   alpha  父 t2                                       ← 本机三代 t1 → t2 → t3
//   t4 AI   beta   父 t9（不在看板上） group=squad-b          ← 父终端已经不在：beta 的树根
//   t5 AI   beta   父 t1（在 alpha）                           ← 父终端在别的项目：挂在 t1 下面
//   t6 普通 beta   无父            role=runner group=squad-b   ← 下面挂着 AI（t7）：一直显示
//   t7 AI   beta   父 t6
//   t8 普通 alpha  父 t1                                       ← 下面没有 AI：默认收起
//   t11 普通 beta  无父                                        ← 下面没有 AI 的树根：默认收起
const ALPHA = "alpha-repo";
const BETA = "beta-repo";

const MAIN_TERMINALS: readonly TreeTerminal[] = [
  { address: "t1", name: "lead-claude", kind: "claude", project: ALPHA, parent: null, labels: { role: "planner", group: "squad-a" } },
  { address: "t2", name: "mid-claude", kind: "claude", project: ALPHA, parent: "t1", labels: { role: "coder" } },
  { address: "t3", name: "leaf-agy", kind: "agy", project: ALPHA, parent: "t2" },
  { address: "t4", name: "orphan-claude", kind: "claude", project: BETA, parent: "t9", labels: { group: "squad-b" } },
  { address: "t5", name: "cross-claude", kind: "claude", project: BETA, parent: "t1" },
  { address: "t6", name: "host-shell", kind: "shell", project: BETA, parent: null, labels: { role: "runner", group: "squad-b" } },
  { address: "t7", name: "hosted-claude", kind: "claude", project: BETA, parent: "t6" },
  { address: "t8", name: "idle-shell", kind: "shell", project: ALPHA, parent: "t1" },
  { address: "t11", name: "loose-shell", kind: "shell", project: BETA, parent: null },
];

const MAIN_PLACEMENT: Readonly<Record<string, string>> = {
  "m1:t1": rootOf(ALPHA),
  "m1:t2": under("m1:t1"),
  "m1:t3": under("m1:t2"),
  "m1:t5": under("m1:t1"),
  "m1:t8": under("m1:t1"),
  "m1:t4": rootOf(BETA),
  "m1:t6": rootOf(BETA),
  "m1:t7": under("m1:t6"),
  "m1:t11": rootOf(BETA),
};

const MAIN_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "m1:t1": { role: "planner" },
  "m1:t2": { role: "coder" },
  "m1:t3": {},
  "m1:t4": {},
  "m1:t5": {},
  "m1:t6": { role: "runner" },
  "m1:t7": {},
  "m1:t8": {},
  "m1:t11": {},
};

const onceEach = (placement: Readonly<Record<string, string>>): Record<string, number> =>
  Object.fromEntries(Object.keys(placement).map((id) => [id, 1]));

// 标签前可以带说明文字：显示的文字里含着期望的值就算对，否则原样给出（便于看出显示了什么）。
function labelsAsSeen(
  seen: Readonly<Record<string, Readonly<Record<string, string>>>>,
  expected: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.keys(expected).map((id) => {
    const row = seen[id];
    if (row === undefined) return [id, { "(左栏没有这一行)": "" }];
    return [id, Object.fromEntries(Object.entries(row).map(([key, text]) => {
      const want = expected[id]?.[key];
      return [key, want !== undefined && text.includes(want) ? want : text];
    }))];
  }));
}

it("#352 1 树：三代 t1→t2→t3、父终端已不在的、父终端在别的项目的、普通终端，在左栏都出现且只出现一次；子终端在父终端下面、多缩一级；父终端不在的是它项目下的树根", async () => {
  await withTreeBoard(MAIN_TERMINALS, "lead-claude", async ({ page, sidebar }) => {
    await expect.poll(async () => {
      await expandAllCollapsed(sidebar);
      return (await readSidebarTree(page)).placement;
    }, { message: "父子关系跟 parentTerminalId 一致（收起的点开后算）", timeout: 5_000 }).toEqual(MAIN_PLACEMENT);
    const tree = await readSidebarTree(page);
    expect.soft(tree.counts, "每个终端在左栏只出现一次").toEqual(onceEach(MAIN_PLACEMENT));
    expect.soft(tree.shown, "点开后每个终端的行都看得见").toEqual(Object.keys(MAIN_PLACEMENT).sort());
    expect(tree.indentProblems, "子终端在父终端下方、比父终端多缩进").toEqual([]);
  });
});

it("#352 2 普通终端：下面挂着 AI 的普通终端和它下面的 AI 不用点就看得到；下面没有 AI 的普通终端默认收起，点开后列出", async () => {
  await withTreeBoard(MAIN_TERMINALS, "lead-claude", async ({ page, sidebar }) => {
    const betaToggle = sidebar.locator('[data-project-name="beta-repo"] [data-testid^="project-row-"] [aria-expanded="false"]');
    await betaToggle.waitFor({ state: "visible", timeout: 5_000 });
    await betaToggle.click();
    const watched = ["m1:t6", "m1:t7", "m1:t8", "m1:t11"];
    const visibility = async (): Promise<Record<string, boolean>> => {
      const { shown } = await readSidebarTree(page);
      return Object.fromEntries(watched.map((id) => [id, shown.includes(id)]));
    };
    await expect.poll(visibility, { message: "没点任何开关时：t6、t7 看得到，t8、t11 收起", timeout: 5_000 })
      .toEqual({ "m1:t6": true, "m1:t7": true, "m1:t8": false, "m1:t11": false });
    await expandAllCollapsed(sidebar);
    expect(await visibility(), "点开收起的地方后：t8、t11 列出来").toEqual({ "m1:t6": true, "m1:t7": true, "m1:t8": true, "m1:t11": true });
  });
});

it("#352 3 标签：左栏带 role= 的终端那一行看得到角色值，按 #472 不显示 group= 分组标签，不带的不显示空标签", async () => {
  await withTreeBoard(MAIN_TERMINALS, "lead-claude", async ({ page, sidebar }) => {
    await expect.poll(async () => {
      await expandAllCollapsed(sidebar);
      return labelsAsSeen((await readSidebarTree(page)).labels, MAIN_LABELS);
    }, { message: "每一行 data-label-key 标出的 role 跟终端标签一致且左栏不显示 group 标签", timeout: 5_000 }).toEqual(MAIN_LABELS);
  });
});

const AFTER_CHANGES_PLACEMENT: Readonly<Record<string, string>> = {
  "m1:t1": rootOf(ALPHA),
  "m1:t2": under("m1:t1"),
  "m1:t20": under("m1:t2"),
  "m1:t5": under("m1:t1"),
  "m1:t8": under("m1:t1"),
  "m1:t4": rootOf(BETA),
  "m1:t6": rootOf(BETA),
  "m1:t7": under("m1:t6"),
  "m1:t11": rootOf(BETA),
};

const LIVE_UPDATE_INITIAL_TERMINALS: readonly TreeTerminal[] = MAIN_TERMINALS.map((terminal) =>
  terminal.address === "t1"
    ? { ...terminal, labels: { role: "triager", group: "squad-a" } }
    : terminal,
);

async function readT1LiveLabelView(page: Page, tree: SidebarTree) {
  const t1Row = page.locator('aside.board-sidebar [data-terminal-id="m1:t1"]');
  const rowAria = (await t1Row.getAttribute("aria-label")) ?? "";
  const buttonTitle = (await t1Row.locator("button.agent-row").getAttribute("title")) ?? "";
  const convHeader = page.getByTestId("conversation-view").locator("header");
  const headerText = (await convHeader.textContent()) ?? "";
  const headerGroupCount = await convHeader.locator('[data-label-key="group"]').count();
  const sidebarRole = tree.labels["m1:t1"]?.["role"] ?? null;
  return {
    sidebarT1Group: tree.labels["m1:t1"]?.["group"] ?? null,
    sidebarT1Role: sidebarRole?.includes("planner") === true ? "planner" : sidebarRole,
    sidebarT1AriaHasPlanner: rowAria.includes("planner") && !rowAria.includes("triager"),
    sidebarT1TitleHasPlanner: buttonTitle.includes("planner") && !buttonTitle.includes("triager"),
    headerT1Role: headerText.includes("planner") && !headerText.includes("triager") ? "planner" : headerText,
    headerGroupCount,
  };
}

it("#352 4 跟着变：后台推来新开一个终端（父是 t2）、关掉 t3、改 t1 的角色与 group 标签，左栏与对话页头不刷新页面就变成对的样子", async () => {
  await withTreeBoard(LIVE_UPDATE_INITIAL_TERMINALS, "lead-claude", async ({ page, sidebar, hcRecord, pushEvents }) => {
    await expect.poll(async () => {
      const tree = await readSidebarTree(page);
      const headerText = (await page.getByTestId("conversation-view").locator("header").textContent()) ?? "";
      return {
        t3: tree.counts["m1:t3"] ?? 0,
        t20: tree.counts["m1:t20"] ?? 0,
        sidebarHasTriager: tree.labels["m1:t1"]?.["role"]?.includes("triager") === true,
        headerHasTriager: headerText.includes("triager"),
      };
    }, { message: "变化前：左栏有 t3、还没有 t20，t1 在左栏与对话页头初始角色为 triager", timeout: 5_000 })
      .toEqual({ t3: 1, t20: 0, sidebarHasTriager: true, headerHasTriager: true });
    await page.evaluate("window.__tree352NoReload = 'kept'");

    pushEvents([
      { type: "created", terminal: "t20", data: hcRecord({ address: "t20", name: "fresh-claude", kind: "claude", project: ALPHA, parent: "t2" }) },
      { type: "finished", terminal: "t3", data: { reason: "exited", exit_code: 0, signal: null, finished_ms: Date.now() } },
      { type: "removed", terminal: "t3", data: {} },
      { type: "labels", terminal: "t1", data: { labels: { role: "planner", group: "squad-z" } } },
    ]);

    await expect.poll(async () => {
      await expandAllCollapsed(sidebar);
      const tree = await readSidebarTree(page);
      return {
        placement: tree.placement,
        counts: tree.counts,
        ...(await readT1LiveLabelView(page, tree)),
      };
    }, { message: "变化后：t20 挂在 t2 下面，t3 不见了，左栏仍不显示 group，左栏行/读屏/悬停与对话页头角色实时更新为 planner", timeout: 8_000 })
      .toEqual({
        placement: AFTER_CHANGES_PLACEMENT,
        counts: onceEach(AFTER_CHANGES_PLACEMENT),
        sidebarT1Group: null,
        sidebarT1Role: "planner",
        sidebarT1AriaHasPlanner: true,
        sidebarT1TitleHasPlanner: true,
        headerT1Role: "planner",
        headerGroupCount: 0,
      });
    expect(await page.evaluate("window.__tree352NoReload"), "页面没有刷新").toBe("kept");
  });
});

const CYCLE_TERMINALS: readonly TreeTerminal[] = [
  { address: "t1", name: "loop-a-claude", kind: "claude", project: ALPHA, parent: "t2" },
  { address: "t2", name: "loop-b-claude", kind: "claude", project: ALPHA, parent: "t1" },
];

it("#352 5 成环：a 的父是 b、b 的父是 a，看板不卡死，两个终端在左栏各出现一次", async () => {
  await withTreeBoard(CYCLE_TERMINALS, "loop-a-claude", async ({ page, sidebar }) => {
    await expect.poll(async () => {
      await expandAllCollapsed(sidebar);
      const { counts, shown } = await readSidebarTree(page);
      return { counts, shown };
    }, { message: "成环的两个终端各出现一次、都看得见", timeout: 5_000 })
      .toEqual({ counts: { "m1:t1": 1, "m1:t2": 1 }, shown: ["m1:t1", "m1:t2"] });
    expect(await page.evaluate("document.readyState"), "页面还能响应").toBe("complete");
  });
});

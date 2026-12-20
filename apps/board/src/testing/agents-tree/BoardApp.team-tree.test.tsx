// @vitest-environment happy-dom
// #461 验收测试：第 1–9 条。
// 第 1–6 条：左栏团队按谁管谁挂（层次、不按 parent、缺层、底座不显示、没标签照旧、两个项目分开）；
// 第 7–9 条：角色标签、组行能用键盘经过但不打开对话、等你回答的标记照旧。
// 假数据（「标准一套」）和把左栏读成层次的办法见 ./team-tree-test-fixture.ts：
// 只看左栏 role="treeitem" 的行、文档顺序和 aria-level；同级之间谁先谁后不管。
// 行上的「标签」只看行上显示出来的文字（textContent）。
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import {
  IDS,
  PROJECT_A,
  PROJECT_P,
  findRow,
  shapeOf,
  sidebarSection,
  spec,
  standardSet,
  teamBoardProps,
  teamShape,
  textHasGroupTag,
  waitForSidebar,
  withChanges,
  withoutKeys,
  type Shape,
  type TermSpec,
} from "./team-tree-test-fixture.ts";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

async function show(specs: readonly TermSpec[], projectIds: readonly string[] = [PROJECT_A]): Promise<void> {
  render(<BoardApp {...teamBoardProps(specs).props} />);
  await waitForSidebar(projectIds);
}

// 小单第 1 条原文：Q（1）→ S（2）→ 组行 g1、g2（3）→ L1 / L2（4）→ W1 R1 V1 / W2 R2 V2（5）→ X（6，在 W1 下面）。
const STANDARD_SHAPE: Shape = {
  "agent-q": [1, null],
  "agent-s": [2, "agent-q"],
  "group:g1": [3, "agent-s"],
  "group:g2": [3, "agent-s"],
  "agent-l1": [4, "group:g1"],
  "agent-l2": [4, "group:g2"],
  "agent-w1": [5, "agent-l1"],
  "agent-r1": [5, "agent-l1"],
  "agent-v1": [5, "agent-l1"],
  "agent-w2": [5, "agent-l2"],
  "agent-r2": [5, "agent-l2"],
  "agent-v2": [5, "agent-l2"],
  "agent-x": [6, "agent-w1"],
};

it("标准1 层次：标准一套在左栏是 Q(1) → S(2) → 组行 g1、g2(3) → L1/L2(4) → 各组组员(5) → X(6, 在 W1 下)，组员都在本组负责人下面", async () => {
  const specs = standardSet();
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual(STANDARD_SHAPE);
  expect(teamShape({ q: true, s: true }), "推层次的办法跟第 1 条原文一致").toEqual(STANDARD_SHAPE);
});

it("标准2 不按 parent：L1 的 parent 改成没有、W1 的 parent 改成 S、S 的 parent 改成没有，层次跟第 1 条一样", async () => {
  const specs = withChanges(standardSet(), {
    L1: { parent: null },
    W1: { parent: IDS.S },
    S: { parent: null },
  });
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual(STANDARD_SHAPE);
});

it("标准3 缺层：去掉 Q → S 在第 1 层，其余跟着上移一层", async () => {
  const specs = withoutKeys(standardSet(), "Q");
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual(teamShape({ q: false, s: true }));
});

it("标准3 缺层：去掉 S → 组行挂在 Q 下面", async () => {
  const specs = withoutKeys(standardSet(), "S");
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual(teamShape({ q: true, s: false }));
});

it("标准3 缺层：Q、S 都去掉 → 组行在第 1 层", async () => {
  const specs = withoutKeys(standardSet(), "Q", "S");
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual(teamShape({ q: false, s: false }));
});

it("标准3 缺层：去掉 L1 → W1、R1、V1 直接挂在组行 g1 下面", async () => {
  const specs = withoutKeys(standardSet(), "L1");
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual(teamShape({ q: true, s: true, leadless: ["g1"] }));
});

async function expandAllPlainToggles(): Promise<void> {
  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");
  for (let round = 0; round < 10; round += 1) {
    const closed = within(sidebar).queryAllByTestId(/^plain-terminals-toggle-/u).filter((b) => b.getAttribute("aria-expanded") !== "true");
    const first = closed[0];
    if (first === undefined) return;
    await user.click(first);
  }
}

it("标准4 底座不显示：标准一套加普通终端 Y(parent 是 B)，左栏找不到 B（展开所有普通终端也找不到），普通终端个数不算 B，Y 照收起规则在最上层", async () => {
  const specs = [...standardSet(), spec("Y", "m1:t30", { ai: false, parent: IDS.B, name: "plain-y" })];
  await show(specs);
  const sidebar = screen.getByTestId("sidebar-project-list");
  const rootToggle = within(sidebar).getByTestId(`plain-terminals-toggle-${PROJECT_A}`);
  expect(rootToggle.textContent, "最上层收起的普通终端只算 Y 一个").toContain(t("zh-CN", "board.plain_terminals_toggle", { count: 1 }));
  expect(...shapeOf(PROJECT_A, specs)).toEqual({ ...STANDARD_SHAPE, "toggle@project": [1, null] });

  await expandAllPlainToggles();
  expect(...shapeOf(PROJECT_A, specs)).toEqual({ ...STANDARD_SHAPE, "toggle@project": [1, null], "plain-y": [1, null] });
  expect(sidebar.querySelector(`[data-terminal-id="${IDS.B}"]`), "展开后也没有 B 的行").toBeNull();
  expect(sidebar.textContent, "左栏任何地方都没有 B 的名字").not.toContain("pipe-base");
});

it("标准4 底座不显示：只有普通终端的项目里，底座 B2 不显示、不算进普通终端个数，挂在 B2 下的 Z 在最上层", async () => {
  const specs = [
    spec("B2", "m1:t40", { ai: false, role: "base", name: "pipe-base-two", projectId: PROJECT_P }),
    spec("Z", "m1:t41", { ai: false, parent: "m1:t40", name: "plain-z", projectId: PROJECT_P }),
  ];
  await show(specs, [PROJECT_P]);
  const section = sidebarSection(PROJECT_P);
  expect(within(section).getByTestId(`plain-terminals-toggle-${PROJECT_P}`).textContent).toContain(t("zh-CN", "board.plain_terminals_toggle", { count: 1 }));
  expect(section.textContent, "项目行上的普通终端个数不算 B2").not.toContain(t("zh-CN", "board.project_terminal_count", { count: 2 }));
  await expandAllPlainToggles();
  expect(...shapeOf(PROJECT_P, specs)).toEqual({ "toggle@project": [1, null], "plain-z": [1, null] });
  expect(screen.getByTestId("sidebar-project-list").textContent).not.toContain("pipe-base-two");
});

it("标准5 没标签照旧：没有 role（含只有 group 没有 role）、旁活角色（researcher / side_reviewer / prototyper，只进翻译表不算工作组角色）、负责人缺 group 的终端都照 parent 挂", async () => {
  const specs = [
    ...standardSet(),
    spec("RS", "m1:t50", { role: "researcher", parent: IDS.Q }),
    spec("SR", "m1:t55", { role: "side_reviewer", parent: IDS.Q }),
    spec("PT", "m1:t56", { role: "prototyper", parent: IDS.Q }),
    spec("LX", "m1:t51", { role: "lead", parent: IDS.W2 }),
    spec("GX", "m1:t53", { group: "g1", parent: IDS.R2 }),
    spec("NX", "m1:t54", {}),
  ];
  await show(specs);
  expect(...shapeOf(PROJECT_A, specs)).toEqual({
    ...STANDARD_SHAPE,
    "agent-rs": [2, "agent-q"],
    "agent-sr": [2, "agent-q"],
    "agent-pt": [2, "agent-q"],
    "agent-lx": [6, "agent-w2"],
    "agent-gx": [6, "agent-r2"],
    "agent-nx": [1, null],
  });
});

it("标准6 两个项目分开：项目 P 只有组 g3（负责人加工人），A 照标准一套 → g3 的组行在 P 里第 1 层，不挂到 A 的调度下面", async () => {
  const specs = [
    ...standardSet(),
    spec("L3", "m1:t60", { role: "lead", group: "g3", projectId: PROJECT_P }),
    spec("W3", "m1:t61", { role: "worker", group: "g3", parent: "m1:t60", projectId: PROJECT_P }),
  ];
  await show(specs, [PROJECT_A, PROJECT_P]);
  expect(...shapeOf(PROJECT_P, specs)).toEqual({
    "group:g3": [1, null],
    "agent-l3": [2, "group:g3"],
    "agent-w3": [3, "agent-l3"],
  });
  expect(...shapeOf(PROJECT_A, specs)).toEqual(STANDARD_SHAPE);
});

// 小单「角色怎么认」那张表：标签上显示的中文 / 英文。
const ROLE_TEXT: Readonly<Record<Locale, Readonly<Record<string, string>>>> = {
  "zh-CN": { liaison: "对接", dispatcher: "调度", lead: "负责人", worker: "工人", reviewer: "审查", verifier: "验收" },
  en: { liaison: "Liaison", dispatcher: "Dispatcher", lead: "Lead", worker: "Worker", reviewer: "Reviewer", verifier: "Verifier" },
};
const ROLE_ROWS: ReadonlyArray<readonly [row: string, role: string]> = [
  ["agent-q", "liaison"], ["agent-s", "dispatcher"],
  ["agent-l1", "lead"], ["agent-w1", "worker"], ["agent-r1", "reviewer"], ["agent-v1", "verifier"],
  ["agent-l2", "lead"], ["agent-w2", "worker"], ["agent-r2", "reviewer"], ["agent-v2", "verifier"],
];
const UNDER_GROUP: Readonly<Record<string, readonly string[]>> = {
  g1: ["agent-l1", "agent-w1", "agent-r1", "agent-v1", "agent-x"],
  g2: ["agent-l2", "agent-w2", "agent-r2", "agent-v2"],
};

function rowText(specs: readonly TermSpec[], label: string): string {
  return findRow(PROJECT_A, specs, label).textContent;
}

function expectRoleTags(specs: readonly TermSpec[], locale: Locale): void {
  const words = ROLE_TEXT[locale];
  for (const [row, role] of ROLE_ROWS) {
    const text = rowText(specs, row);
    expect(text, `${row} 行上有角色标签「${words[role] ?? role}」`).toContain(words[role]);
    for (const [otherRole, word] of Object.entries(words)) {
      if (otherRole !== role) expect(text, `${row} 行上不该有「${word}」`).not.toContain(word);
    }
  }
}

function expectGroupTagsOnlyOnGroupRows(specs: readonly TermSpec[]): void {
  for (const [group, rows] of Object.entries(UNDER_GROUP)) {
    expect(textHasGroupTag(findRow(PROJECT_A, specs, `group:${group}`), group), `组行上显示 ${group}`).toBe(true);
    for (const row of rows) {
      expect(textHasGroupTag(findRow(PROJECT_A, specs, row), group), `${row} 挂在组行下面，行上不再出现 ${group}`).toBe(false);
    }
  }
}

it.each(["zh-CN", "en"] as const)("标准7 角色标签（%s）：标准一套每个团队角色行上有照表的角色标签，W1 显示「工人」不显示 worker.simple；researcher 显示翻译；未知角色显示原值；组名只在组行上", async (locale) => {
  const specs = [
    ...standardSet(),
    spec("RS", "m1:t50", { role: "researcher", parent: IDS.Q }),
    spec("HP", "m1:t51", { role: "helper", parent: IDS.Q }),
  ];
  render(<BoardApp {...teamBoardProps(specs, locale).props} />);
  await waitForSidebar();
  expectRoleTags(specs, locale);
  expect(rowText(specs, "agent-w1"), "W1 不显示原值 worker.simple").not.toContain("worker.simple");
  expect(rowText(specs, "agent-w2"), "W2 不显示原值 worker.simple").not.toContain("worker.simple");
  const expectedResearcher = locale === "zh-CN" ? "调研" : "Researcher";
  expect(rowText(specs, "agent-rs"), "researcher 显示翻译").toContain(expectedResearcher);
  expect(rowText(specs, "agent-rs"), "researcher 不显示原值").not.toContain("researcher");
  expect(rowText(specs, "agent-hp"), "role 不在表里的照现在显示原值").toContain("helper");
  expectGroupTagsOnlyOnGroupRows(specs);
});

it("标准8 组行：组行是带 aria-level 的 treeitem；从 S 按下到组行、再按下到该组负责人；在 L1 上按左键回到组行 g1", async () => {
  const user = userEvent.setup();
  const specs = standardSet();
  render(<BoardApp {...teamBoardProps(specs).props} />);
  await waitForSidebar();
  const g1 = findRow(PROJECT_A, specs, "group:g1");
  const g2 = findRow(PROJECT_A, specs, "group:g2");
  for (const row of [g1, g2]) {
    expect(row.getAttribute("role")).toBe("treeitem");
    expect(row.getAttribute("aria-level") ?? "", "组行有 aria-level").toMatch(/^[1-9]\d*$/u);
  }

  findRow(PROJECT_A, specs, "agent-s").focus();
  await user.keyboard("{ArrowDown}");
  const reached = document.activeElement;
  expect(reached === g1 || reached === g2, "从 S 按下，焦点到组行").toBe(true);
  await user.keyboard("{ArrowDown}");
  const lead = findRow(PROJECT_A, specs, reached === g2 ? "agent-l2" : "agent-l1");
  expect(document.activeElement, "再按下，焦点到这个组的负责人").toBe(lead);

  findRow(PROJECT_A, specs, "agent-l1").focus();
  await user.keyboard("{ArrowLeft}");
  expect(document.activeElement, "在 L1 上按左键回到组行 g1").toBe(findRow(PROJECT_A, specs, "group:g1"));
});

function selectedRows(): readonly Element[] {
  return within(screen.getByTestId("sidebar-project-list")).getAllByRole("treeitem").filter((el) => el.getAttribute("aria-selected") === "true");
}

it("标准8 组行：打开 S 的对话后，点组行、在组行上按回车，打开的对话和选中的行都不变", async () => {
  const user = userEvent.setup();
  const specs = standardSet();
  const board = teamBoardProps(specs);
  render(<BoardApp {...board.props} />);
  await waitForSidebar();
  await user.click(within(findRow(PROJECT_A, specs, "agent-s")).getByTestId(`agent-open-${IDS.S}`));
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).toContain("All done!"); });
  const sRow = findRow(PROJECT_A, specs, "agent-s");
  expect(selectedRows()).toEqual([sRow]);

  const g1 = findRow(PROJECT_A, specs, "group:g1");
  await user.click(g1.querySelector("button") ?? g1);
  await user.click(g1);
  g1.focus();
  await user.keyboard("{Enter}");

  expect(selectedRows(), "选中的还是 S 那一行，组行没被选中").toEqual([findRow(PROJECT_A, specs, "agent-s")]);
  expect(screen.getByTestId("conversation-view").textContent, "打开的还是 S 的对话").toContain("All done!");
  expect(screen.queryByTestId("conversation-error")).toBeNull();
  expect(board.conversationRequests.filter((id) => id !== IDS.S), "没去拉别的 AI 的对话").toEqual([]);
});

it("标准9 等你回答的标记：W1 在等你回答时（已按谁管谁挂在 g1、L1 下面），W1 行上有单独的无文字等你标记且读屏含细分状态、项目行显示 1 个等你；别的行没有", async () => {
  const specs = withChanges(standardSet(), { W1: { status: "waiting" } });
  render(<BoardApp {...teamBoardProps(specs).props} />);
  await waitForSidebar();
  expect(...shapeOf(PROJECT_A, specs)).toEqual(teamShape({ q: true, s: true }));
  const w1 = findRow(PROJECT_A, specs, "agent-w1");
  const mark = within(w1).getByTestId(`agent-waiting-mark-${IDS.W1}`);
  expect(mark.textContent).toBe("");
  expect(w1.getAttribute("aria-label")).toContain(t("zh-CN", "board.status_waiting_answer"));
  const sidebar = screen.getByTestId("sidebar-project-list");
  expect(within(sidebar).getAllByTestId(/^agent-waiting-mark-/u), "左栏 AI 行里只有 W1 有等你标记").toEqual([mark]);
  const projectMark = within(sidebarSection(PROJECT_A)).getByTestId(`project-waiting-mark-${PROJECT_A}`);
  expect(projectMark.textContent).toBe(t("zh-CN", "board.project_waiting_badge", { count: 1 }));
});

// @vitest-environment happy-dom
import { enMessages, type Locale } from "@orca-board/i18n";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  ALPHA,
  ALPHA_ID,
  BETA,
  BETA_ID,
  GAMMA,
  GAMMA_ID,
  OPEN_AGENT,
  OTHER_NAME,
  bottomEntriesOf,
  bottomEntryByTestId,
  chooseFilter,
  ciPage,
  conversationListShown,
  detailStage,
  expandedOf,
  issuesPage,
  keysWithValue,
  openBoardWithConversation,
  openIssuesPage,
  pageTexts,
  readFilter,
  selectedTreeItem,
  setViewportWidth,
  labelOf,
  textOf,
  toggleOf,
} from "./sidebar-issues-test-fixture.tsx";
import { moreMenuTexts, openBoardPage, openMoreMenu } from "./open-board-page-test-fixture.ts";

// #532 验收标准 1–5、7（按 #648 U11 / #771 更新，组件测试，宽屏 1280px）：左栏底部「总览、工单、更多」接通主区「工单」与「CI」子页（CI、额度、设备、语言切换在「更多」里），左栏始终保留对话列表，工单页带按项目筛选控件。

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

interface EntriesSeen {
  readonly tabCount: number;
  readonly headerTitle: string;
  readonly labels: string[];
  readonly moreLabels: string[];
  readonly pressed: (string | null)[];
  readonly listShown: boolean;
  readonly issuesShown: boolean;
}

async function readDefaultEntries(locale: Locale): Promise<EntriesSeen> {
  const { user, sidebar } = await openBoardWithConversation(locale);
  const entries = bottomEntriesOf(sidebar);
  const seen: Omit<EntriesSeen, "moreLabels"> = {
    tabCount: sidebar.querySelectorAll('[role="tablist"], [role="tab"]').length,
    headerTitle: sidebar.querySelector('[data-testid="sidebar-header"]')?.textContent.trim() ?? "",
    labels: entries.map(labelOf),
    pressed: entries.map((el) => el.getAttribute("aria-pressed")),
    listShown: conversationListShown(sidebar),
    issuesShown: issuesPage() !== null,
  };
  const moreLabels = moreMenuTexts(await openMoreMenu((el) => user.click(el), sidebar));
  cleanup();
  return { ...seen, moreLabels };
}

it("#532 第 1 条（按 #648 U11 / #771 更新）：左栏无 tablist，顶部显示对话标题，底部有「总览、工单、更多」，「更多」里有 CI、额度、设备、语言切换，默认均未按下且左栏始终显示对话列表", async () => {
  const zh = await readDefaultEntries("zh-CN");
  const en = await readDefaultEntries("en");
  const defaults = { tabCount: 0, pressed: ["false", "false", "false"], listShown: true, issuesShown: false };
  expect(zh).toEqual({ headerTitle: "对话", labels: ["总览", "工单", "更多"], moreLabels: ["CI", "额度", "设备", "切换界面语言", "中/EN"], ...defaults });
  expect(en).toEqual({ headerTitle: enMessages["board.conversations_title"], labels: ["Work", "Issues", "More"], moreLabels: ["CI", "Quota", "Devices", "Switch display language", "EN/ZH"], ...defaults });
  const enIssues = en.labels[1] ?? "";
  expect(enIssues).toMatch(/^[A-Za-z][A-Za-z -]*$/u);
  const zhKeys = keysWithValue("zh-CN", "工单");
  expect(keysWithValue("en", enIssues).filter((key) => zhKeys.includes(key))).not.toEqual([]);
});

it("#532 第 2 条（按 #648 U11 更新）：点底部「工单」后右侧主区打开工单页且左栏对话列表保留展开状态；点左栏对话行切回对话视图且选中状态恢复", async () => {
  const { user, sidebar } = await openBoardWithConversation("zh-CN");
  await user.click(toggleOf(sidebar, BETA_ID));
  const readTree = () => ({
    alpha: expandedOf(sidebar, ALPHA_ID),
    beta: expandedOf(sidebar, BETA_ID),
    gamma: expandedOf(sidebar, GAMMA_ID),
    selected: selectedTreeItem(sidebar),
  });
  const before = readTree();
  expect(before).toEqual({ alpha: "true", beta: "true", gamma: "false", selected: OPEN_AGENT });

  const issuesBtn = bottomEntryByTestId(sidebar, "issues-open-button");
  await openBoardPage((el) => user.click(el), "issues");
  await waitFor(() => {
    const stage = detailStage();
    expect(stage !== null ? issuesPage(stage) : null, "右侧主区出现工单页").not.toBeNull();
  });
  expect(issuesBtn.getAttribute("aria-pressed")).toBe("true");
  expect(issuesPage(sidebar), "左栏内不再内嵌工单页").toBeNull();
  expect(conversationListShown(sidebar), "左栏始终保留对话列表").toBe(true);
  expect(screen.queryByTestId("conversation-view"), "主区当前被工单页替换").toBeNull();
  expect({
    alpha: expandedOf(sidebar, ALPHA_ID),
    beta: expandedOf(sidebar, BETA_ID),
    gamma: expandedOf(sidebar, GAMMA_ID),
  }).toEqual({ alpha: "true", beta: "true", gamma: "false" });

  const agentRow = sidebar.querySelector<HTMLElement>(`[data-testid="agent-open-${OPEN_AGENT}"]`);
  if (agentRow === null) throw new Error(`missing agent-open-${OPEN_AGENT}`);
  await user.click(agentRow);
  await waitFor(() => {
    expect(screen.queryByTestId("conversation-view")).not.toBeNull();
  });
  expect(issuesPage(), "切回对话后工单页关闭").toBeNull();
  expect(issuesBtn.getAttribute("aria-pressed")).toBe("false");
  expect(readTree(), "切回后项目展开状态与选中的对话完整保留").toEqual(before);
});

it("#532 第 3 条（按 #648 U11 更新）：底部「工单」和「更多」里的「CI」用键盘打开，「工单」「更多」通过 aria-pressed 互斥高亮并在主区切换，点左栏对话后清除高亮", async () => {
  const { user, sidebar } = await openBoardWithConversation("zh-CN");
  const issuesBtn = bottomEntryByTestId(sidebar, "issues-open-button");
  const moreBtn = bottomEntryByTestId(sidebar, "more-open-button");

  issuesBtn.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => {
    expect(issuesBtn.getAttribute("aria-pressed")).toBe("true");
    expect(moreBtn.getAttribute("aria-pressed")).toBe("false");
    expect(issuesPage(detailStage() ?? document)).not.toBeNull();
  });

  moreBtn.focus();
  await user.keyboard("{Enter}");
  await screen.findByTestId("more-menu-popup");
  await user.keyboard("{Home}{Enter}");
  await waitFor(() => {
    expect(moreBtn.getAttribute("aria-pressed")).toBe("true");
    expect(issuesBtn.getAttribute("aria-pressed")).toBe("false");
    expect(ciPage(detailStage() ?? document)).not.toBeNull();
    expect(issuesPage()).toBeNull();
  });

  const agentRow = sidebar.querySelector<HTMLElement>(`[data-testid="agent-open-${OPEN_AGENT}"]`);
  if (agentRow === null) throw new Error(`missing agent-open-${OPEN_AGENT}`);
  await user.click(agentRow);
  await waitFor(() => {
    expect(issuesBtn.getAttribute("aria-pressed")).toBe("false");
    expect(moreBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("conversation-view")).not.toBeNull();
  });
});

it("#532 第 4 条：工单页上有项目筛选控件，选项是「全部项目」加每个 remote_repo 项目名，本地项目和「其他」不出现，默认「全部项目」", async () => {
  const { user, sidebar } = await openBoardWithConversation("zh-CN");
  const page = await openIssuesPage(user, sidebar);
  const state = await readFilter(user, page);
  expect(state.options[0], "第一项是「全部项目」").toBe("全部项目");
  expect([...state.options].sort(), "选项只有「全部项目」和两个 remote_repo 项目").toEqual(["全部项目", ALPHA, BETA].sort());
  expect(state.options, "本地项目、「其他」不出现").not.toEqual(expect.arrayContaining([GAMMA]));
  expect(state.options, "「其他」不出现").not.toEqual(expect.arrayContaining([OTHER_NAME]));
  expect(state.selected, "默认选中「全部项目」").toBe("全部项目");
});

it("#532 第 5 条（按 #648 U11 更新）：在工单页选了某个项目，切回左栏某个对话再点「工单」，选中的还是那个项目", async () => {
  const { user, sidebar } = await openBoardWithConversation("zh-CN");
  const page = await openIssuesPage(user, sidebar);
  await chooseFilter(user, page, BETA);
  expect((await readFilter(user, page)).selected, "刚选的是乙").toBe(BETA);

  const agentRow = sidebar.querySelector<HTMLElement>(`[data-testid="agent-open-${OPEN_AGENT}"]`);
  if (agentRow === null) throw new Error(`missing agent-open-${OPEN_AGENT}`);
  await user.click(agentRow);
  await waitFor(() => { expect(screen.queryByTestId("conversation-view")).not.toBeNull(); });
  const back = await openIssuesPage(user, sidebar);
  expect((await readFilter(user, back)).selected, "切走再切回，选中的还是乙").toBe(BETA);
});

async function readNewTexts(locale: Locale): Promise<string[]> {
  const { user, sidebar } = await openBoardWithConversation(locale);
  const page = await openIssuesPage(user, sidebar);
  const filter = await readFilter(user, page);
  const issuesEntryText = textOf(bottomEntryByTestId(sidebar, "issues-open-button"));
  const texts = [...new Set([issuesEntryText, filter.options[0] ?? "", ...pageTexts(page, [ALPHA, BETA])])];
  cleanup();
  return texts;
}

it("#532 第 7 条：新加的界面文字（「工单」入口、「全部项目」、工单页文案）来自两份词典的同一个键，英文界面不出现中文", async () => {
  const zh = await readNewTexts("zh-CN");
  const en = await readNewTexts("en");
  expect(zh, "中文界面上有「工单」和「全部项目」").toEqual(expect.arrayContaining(["工单", "全部项目"]));
  expect(zh.length, "中文：至少有入口、「全部项目」、工单页文案三段文字").toBeGreaterThanOrEqual(3);
  expect(zh.filter((text) => keysWithValue("zh-CN", text).length === 0)).toEqual([]);
  expect(en.filter((text) => keysWithValue("en", text).length === 0)).toEqual([]);
  expect(en.filter((text) => /\p{Script=Han}/u.test(text))).toEqual([]);
  const zhKeys = new Set(zh.flatMap((text) => keysWithValue("zh-CN", text)));
  const shared = new Set(en.flatMap((text) => keysWithValue("en", text)).filter((key) => zhKeys.has(key)));
  expect(shared.size).toBeGreaterThanOrEqual(3);
});

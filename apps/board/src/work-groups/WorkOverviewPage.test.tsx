// @vitest-environment happy-dom
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  LONG_FILE_NAME, NOW_MS, PRACTICE, STAGES, block, buttonIn, countOf, doing, found, gap, githubGap, idleChild, issue, jumpBar, jumpButton,
  listedNumbers, lost, merged, minutesAgo, numberedIssues, overview, progress, queued, renderPage, renderState, review, row, split,
  startedChild, textOf, waiting, type PageState, type WorkOverview,
} from "./work-overview-test-fixture.ts";

// #1348 进度总览整页：四种情况、四个数、查不到、读取中和失败、重试、时长自己走、中英文。各块自己的规则在同名的分块测试里。

const BLOCK_NAMES = ["等你定", "在做", "排队中", "最近完成"] as const;
const counts = (): string[] => BLOCK_NAMES.map((name) => countOf(name));

const LIAISON = issue(1192, "对接热替换：服务端状态机、orca liaison CLI 与看板网页一键无断档换新对接");
const REVIEW = issue(704, "看板切回前台时自动换成新版本（第 88 条）");
const FLAKY = issue(1088, `偶发失败：${LONG_FILE_NAME}`);
const SPLIT = issue(1176, "测试瘦身(1/5)：合并对话页头模型与额度重复测试及 10 套平行夹具");
const PART = issue(1213, "测试瘦身(1/5) 第 1 份：页头用量与额度的纯计算、纯显示分支在单测里一次测全");
const QUEUED = issue(1194, "手机看板：键盘弹出后一打字，背后的对话内容会往下跳", PRACTICE);
const MERGED = issue(1158, "看板对话页：带图片的消息显示两遍（记录里多了 [Image #N] 前缀，本地「已送达」气泡没合并掉）");

const SOME_TITLE = "巡检全机 AI（1166-1）：统一卡住判定引擎、提示框规则表、误报台账与查询/反馈命令";

const question = waiting("agent/m1:t_liaison", { question: "总览里「最近完成」留多久：24 小时，还是 7 天？", issue: LIAISON, agentName: "对接 claude", since: minutesAgo(35) });
const review704 = review(REVIEW, 3015);
const parent = split(SPLIT, 3, [startedChild(PART, progress("coding", 18)), idleChild(issue(1214, "测试瘦身(1/5) 第 2 份：接口测试收拢"), 1213)]);

const MANY = overview({
  waiting: found([question, waiting("agent/m1:t_worker", { kind: "approval", question: "允许运行 pnpm install" }), review704]),
  inProgress: found([doing(FLAKY, progress("coding", 56)), parent, ...numberedIssues(10, 1300, SOME_TITLE).map((ref) => doing(ref, progress("reviewing", 8)))]),
  queued: found([queued(QUEUED, 1193), ...numberedIssues(7, 1400, SOME_TITLE).map((ref) => queued(ref, null))]),
  justMerged: found([merged(MERGED, 21), ...numberedIssues(8, 1500, SOME_TITLE).map((ref) => merged(ref, 200))]),
});
const ONE = overview({
  waiting: found([question]), inProgress: found([doing(FLAKY, progress("coding", 56))]), queued: found([queued(QUEUED, 1193)]), justMerged: found([merged(MERGED, 21)]),
});
const NOTHING = overview({});
/** 终端和流水账都断了：等你定只剩要核对的，另外三块整块查不到。 */
const BROKEN = overview({ waiting: found([review704], [gap("terminals")]), inProgress: lost(gap("journal")), queued: lost(gap("terminals")), justMerged: lost(gap("journal")) });

const EMPTY_TEXTS = ["暂无等你定的事", "暂无在做的工单", "暂无排队中的工单", "最近 24 小时暂无合入的工单"];
const emptyTextsShown = (): string[] => EMPTY_TEXTS.filter((text) => document.body.textContent.includes(text));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each<{ readonly situation: string; readonly data: WorkOverview; readonly shown: readonly string[]; readonly emptyTexts: readonly string[] }>([
  { situation: "很多", data: MANY, shown: ["3", "12", "8", "9"], emptyTexts: [] },
  { situation: "各一条", data: ONE, shown: ["1", "1", "1", "1"], emptyTexts: [] },
  { situation: "真的没有", data: NOTHING, shown: ["0", "0", "0", "0"], emptyTexts: EMPTY_TEXTS },
  { situation: "查不到", data: BROKEN, shown: ["至少 1", "查不到", "查不到", "查不到"], emptyTexts: [] },
])("第 8、9 条 四种情况的数字和空状态：$situation", ({ data, shown, emptyTexts }) => {
  renderPage(data);
  expect(counts()).toEqual(shown);
  expect(emptyTextsShown()).toEqual(emptyTexts);
});

it("第 8 条 暂无等你定的事时不亮琥珀色，有才亮", () => {
  const amber = (root: HTMLElement): boolean => [root, ...root.querySelectorAll("*")].some((node) => (node.getAttribute("class") ?? "").includes("status-waiting"));
  const { update } = renderPage(ONE);
  expect([amber(block("等你定")), amber(jumpButton("等你定"))]).toEqual([true, true]);
  update(NOTHING);
  expect([amber(block("等你定")), amber(jumpButton("等你定"))]).toEqual([false, false]);
});

it.each<[name: (typeof BLOCK_NAMES)[number], broken: Partial<WorkOverview>, reason: RegExp]>([
  ["等你定", { waiting: lost(gap("terminals"), gap("inbox"), githubGap("timeout")) }, /查不到 · (?:终端状态没连上|收件箱读不出来|GitHub 连不上|读取 GitHub)/u],
  ["在做", { inProgress: lost(gap("journal")) }, /查不到 · 流水账读不出来/u],
  ["排队中", { queued: lost(gap("terminals")) }, /查不到 · 终端状态没连上/u],
  ["最近完成", { justMerged: lost(gap("journal")) }, /查不到 · 流水账读不出来/u],
])("第 9 条 只有「%s」整块断了：写原因和「重试」，数字也写「查不到」，别的块照常", (name, broken, reason) => {
  const { update } = renderPage(MANY);
  const others = BLOCK_NAMES.filter((other) => other !== name);
  const before = others.map((other) => [countOf(other), textOf(other)]);

  update(overview({ ...MANY, ...broken }));
  expect(textOf(name)).toMatch(reason);
  expect(buttonIn(name, /重试/u)).not.toBeNull();
  expect(countOf(name)).toBe("查不到");
  expect(emptyTextsShown()).toEqual([]);
  expect(others.map((other) => [countOf(other), textOf(other)])).toEqual(before);
});

it("第 9 条 流水账有几笔没记上：在做、最近完成照列，块顶上写有几笔；都记上了就不写", () => {
  const { update } = renderPage(MANY);
  expect(document.body.textContent).not.toContain("可能不全");
  update(overview({ inProgress: found([doing(FLAKY, progress("coding", 56))], [], 2), justMerged: found([merged(MERGED, 21)], [], 3) }));
  expect(textOf("在做")).toMatch(/可能不全 · 有 2 笔没记上.*#1088/u);
  expect(textOf("最近完成")).toMatch(/可能不全 · 有 3 笔没记上.*#1158/u);
  expect(textOf("排队中") + textOf("等你定")).not.toContain("可能不全");
});

it("怎么算成功：点任何一个「重试」都只叫 onRetry，页面上查得到的还在", async () => {
  const { user, onRetry, onOpenAgent, onOpenIssue } = renderPage(BROKEN);
  const buttons = screen.getAllByRole("button", { name: /重试/u });
  expect(buttons.length, "三块整块断的都有").toBeGreaterThanOrEqual(3);
  for (const button of buttons) await user.click(button);
  expect(onRetry).toHaveBeenCalledTimes(buttons.length);
  expect([...onOpenAgent.mock.calls, ...onOpenIssue.mock.calls]).toEqual([]);
  expect(row("等你定", REVIEW)).toBeTruthy();
});

it.each<{ readonly name: string; readonly state: PageState; readonly shown: string }>([
  { name: "读取中", state: { status: "loading" }, shown: "正在读取进度…" },
  { name: "整个失败", state: { status: "error", isRefreshing: false }, shown: "进度查不到" },
])("$name：只说读取中或查不到，不写成 0、不写成暂无", ({ state, shown }) => {
  renderState(state);
  expect(document.body.innerHTML).toContain(shown);
  expect(document.body.textContent).not.toMatch(/\d/u);
  expect(emptyTextsShown()).toEqual([]);
});

it("整个失败时点「重试」叫 onRetry；查到以后换成内容", async () => {
  const { user, onRetry, update } = renderState({ status: "error", isRefreshing: false });
  await user.click(screen.getByRole("button", { name: /重试/u }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  update(ONE);
  expect(counts()).toEqual(["1", "1", "1", "1"]);
  expect(document.body.textContent).not.toContain("进度查不到");
});

it("怎么算成功：正在重查时旧内容和展开状态都还在", async () => {
  const { user, update } = renderPage(MANY);
  await user.click(screen.getByRole("button", { name: "展开 #1176 的小单" }));
  await user.click(within(block("排队中")).getByRole("button", { name: "再显示 4 张" }));
  const before = BLOCK_NAMES.map((name) => listedNumbers(name));
  update(MANY, { isRefreshing: true });
  expect(BLOCK_NAMES.map((name) => listedNumbers(name))).toEqual(before);
  expect(listedNumbers("在做")).toContain(1213);
  expect(buttonIn("排队中", /再显示/u)).toBeNull();
  expect(document.body.innerHTML).not.toContain("正在读取进度");
});

it("第 10 条 时长只跟着 nowMs 走，不用等新数据", async () => {
  const { user, update } = renderPage(MANY);
  await user.click(screen.getByRole("button", { name: "展开 #1176 的小单" }));
  const shown = (): (string | undefined)[] => [row("等你定", LIAISON), row("在做", FLAKY), row("在做", PART), row("最近完成", MERGED)]
    .map((button) => /\d+ 分钟前?/u.exec(button.textContent)?.[0]);
  expect(shown()).toEqual(["35 分钟", "56 分钟", "18 分钟", "21 分钟前"]);
  update(MANY, { nowMs: NOW_MS + 2 * 60_000 });
  expect(shown()).toEqual(["37 分钟", "58 分钟", "20 分钟", "23 分钟前"]);
});

it.each(BLOCK_NAMES.map((name) => [name]))("第 2 条 点「跳到」里的「%s」，滚动或焦点交给那一块", async (name) => {
  const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockReturnValue(undefined);
  const { user } = renderPage(MANY);
  expect(screen.getByRole("navigation", { name: "跳到" })).toBe(jumpBar());
  await user.click(jumpButton(name));
  const landed = [...scrollIntoView.mock.contexts, document.activeElement]
    .flatMap((node) => node instanceof Element && !jumpBar().contains(node) ? BLOCK_NAMES.filter((candidate) => block(candidate).contains(node)) : []);
  expect([...new Set(landed)]).toEqual([name]);
});

const EN_TITLE = "Flaky test: outbound-github.owner-quote-lock.acceptance.e2e.test.ts";
const en = (number: number): ReturnType<typeof issue> => issue(number, EN_TITLE);
const EN_STATES: readonly { readonly name: string; readonly state: PageState }[] = [
  { name: "loading", state: { status: "loading" } },
  { name: "error", state: { status: "error", isRefreshing: false } },
  { name: "empty", state: { status: "ready", data: NOTHING, isRefreshing: false } },
  { name: "unavailable", state: { status: "ready", isRefreshing: false, data: overview({
    waiting: lost(gap("terminals"), gap("inbox"), githubGap("failed")), inProgress: lost(gap("journal")), queued: lost(gap("terminals")), justMerged: lost(gap("journal")),
  }) } },
  { name: "full", state: { status: "ready", isRefreshing: false, data: overview({
    waiting: found([
      ...(["answer", "approval", "login", "review"] as const).map((kind) => waiting(`agent/m1:t_${kind}`, { kind, question: "Allow pnpm install?", issue: en(10) })),
      waiting("report/7", { agentName: "Liaison", since: null }), waiting("report/8", {}),
    ], [gap("terminals"), gap("inbox"), githubGap("not_logged_in")]),
    inProgress: found([
      split(en(20), 14, [idleChild(en(21), 20), idleChild(en(22), null), ...STAGES.map((stage, index) => startedChild(en(30 + index), progress(stage, 90, "no_later_than")))]),
      doing(en(23), progress("coding", null, "unknown")),
    ], [gap("terminals"), gap("journal"), githubGap("failed")], 2),
    queued: found([queued(en(50), 49), ...[51, 52, 53, 54, 55].map((number) => queued(en(number), null))], [gap("journal"), gap("terminals"), githubGap("no_access")]),
    justMerged: found([merged(en(60), 21), merged(en(61), null)], [], 1),
  }) } },
];

it.each(EN_STATES)("第 12 条 切到英文，页面上和读屏名里都没有中文（$name）", async ({ state }) => {
  const { container, user } = renderState(state, { locale: "en" });
  const seen = [container.innerHTML];
  for (const button of container.querySelectorAll<HTMLElement>("[aria-expanded=false]")) {
    await user.click(button);
    seen.push(container.innerHTML);
  }
  expect(container.textContent).not.toBe("");
  expect(seen.join("").match(/[\p{Script=Han}，。：「」]+/gu) ?? []).toEqual([]);
});

it("第 12 条 页名：中文「进度总览」，英文 Work overview", () => {
  const keys = Object.entries<unknown>(zhCnMessages).filter(([key, text]) => key.startsWith("work_overview.") && text === "进度总览").map(([key]) => key);
  expect(Object.entries(enMessages).filter(([key]) => keys.includes(key)).map(([, text]) => text)).toContain("Work overview");
});

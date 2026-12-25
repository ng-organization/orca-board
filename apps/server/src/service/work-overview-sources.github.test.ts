// 验收测试：#1418 第二段，进度总览怎么问 GitHub。编号对应 #1347 留言「问 GitHub」的 7 条。
// 几个组共用一个号，所以除了结果对不对，还数问了几次、带了什么参数。时间只看 world.nowMs。
import { ISSUES_LIST_MAX_ITEMS } from "@orca-board/contract";
import { expect, it } from "vitest";
import { flagOf, type GhCall } from "./work-overview-github-test-fixture.ts";
import {
  HOUR_MS, MINUTE_MS, OTHER_PROJECT, OTHER_REMOTE, OverviewWorld, PROJECT, REVIEW_LABEL, ago, githubGap, infoOf, itemsOf, labeled, numbersOf, ok,
  oldIssue, worldWith, type Loaded,
} from "./work-overview-sources-test-fixture.ts";

const anyGithubGap = githubGap(expect.any(String));
const anyTime: unknown = expect.any(String);

/** 该有的单里，既没取到、又没写缺口的那几张。 */
function lostSilently(loaded: Loaded, expected: readonly number[], projectId = PROJECT): number[] {
  const hasGap = JSON.stringify(loaded.issueInfo.gaps).includes(projectId);
  return hasGap ? [] : expected.filter((number) => infoOf(loaded, number, projectId) === undefined);
}

it("第 1 条：一轮就两次列表，开着的一次、最近关的一次，字段和上限照口径，列表里有的不再单问", async () => {
  const world = worldWith(
    { number: 101, title: "进度总览的取数", children: [102] }, { number: 102, title: "取数的缓存", parent: 101 },
    { number: 103, title: "刚关的", state: "CLOSED", closedAt: ago(HOUR_MS) },
  );
  for (const issue of [101, 102, 103]) world.startWork(issue);

  const { issueInfo, reviewIssues } = await world.load();

  expect(issueInfo).toEqual(ok(expect.any(Array)));
  expect(itemsOf(issueInfo).toSorted((left, right) => Number(left.number) - Number(right.number))).toEqual([
    { projectId: PROJECT, number: 101, title: "进度总览的取数", parentNumber: null, childNumbers: [102], closed: false },
    { projectId: PROJECT, number: 102, title: "取数的缓存", parentNumber: 101, childNumbers: [], closed: false },
    { projectId: PROJECT, number: 103, title: "刚关的", parentNumber: null, childNumbers: [], closed: true },
  ]);
  expect(reviewIssues).toEqual(ok([]));
  expect(world.github.calls.map((call) => call.what).toSorted()).toEqual(["list closed", "list open"]);
  for (const { args } of world.github.calls) {
    expect(flagOf(args, "--limit")).toBe(String(ISSUES_LIST_MAX_ITEMS));
    expect(flagOf(args, "--json")?.split(",")).toEqual(expect.arrayContaining(["number", "title", "state", "labels", "updatedAt", "url", "parent", "subIssues"]));
  }
});

it.each([60, 300])("第 1 条：间隔 %i 秒，没到不再问，到了再问一轮", async (seconds) => {
  const world = worldWith({ number: 101, title: "旧名字" });
  world.githubRefreshSeconds = seconds;
  const sources = await world.open();
  await sources.load();
  world.github.setIssues([{ number: 101, title: "新名字" }]);
  world.nowMs += (seconds - 1) * 1_000;
  expect(infoOf(await sources.load(), 101)).toMatchObject({ title: "旧名字" });
  expect(world.github.count("list")).toBe(2);
  world.nowMs += 2_000;
  expect(infoOf(await sources.load(), 101)).toMatchObject({ title: "新名字" });
  expect(world.github.count("list")).toBe(4);
});

it.each([24, 168])("第 1 条：最近关的那次盖住「刚做完」的 %i 小时", async (mergedHours) => {
  const closedAt = ago((mergedHours - 1) * HOUR_MS);
  const world = worldWith({ number: 101, title: "窗口边上关的", state: "CLOSED", closedAt });
  world.mergedHours = mergedHours;
  world.record("merged", 101, closedAt, { prNumber: 901 });
  expect(infoOf(await world.load(), 101)).toMatchObject({ title: "窗口边上关的", closed: true });
  expect(world.github.count("view")).toBe(0);
});

it("第 1 条：开着的单多到顶了上限，后面的看不到，要写缺", async () => {
  const world = worldWith(...Array.from(Array(ISSUES_LIST_MAX_ITEMS + 1).keys(), (index) => ({ number: index + 1, title: "一张单" })));
  const { issueInfo, reviewIssues } = await world.load();
  expect([issueInfo.gaps, reviewIssues.gaps]).toEqual([[anyGithubGap], [anyGithubGap]]);
});

it("第 2 条：列表里没有、别的来源提到的单才单问；关了的问到一次就留着，过了间隔也不再问", async () => {
  const world = worldWith(...[11, 12, 13, 14, 15, 99].map((number) => oldIssue(number)));
  world.startWork(11);
  world.record("merged", 12, ago(HOUR_MS), { prNumber: 912 });
  world.setGroups([
    { groupId: "wg-13-abc123", issueNumber: 13, issueQueue: [13, 14] },
    { groupId: "wg-15-abc123", issueNumber: 15, members: ["m1:t_a"] },
  ]);
  world.agents = [{ id: "m1:t_a", groupId: "wg-15-abc123" }];
  const sources = await world.open();

  const { issueInfo } = await sources.load();
  world.nowMs += 2 * MINUTE_MS;
  const later = await sources.load();

  expect(numbersOf(issueInfo)).toEqual([11, 12, 13, 14, 15]);
  expect(issueInfo.gaps).toEqual([]);
  expect(later.issueInfo).toEqual(issueInfo);
  expect(world.github.calls.map((call) => call.what).filter((what) => what.startsWith("view")).toSorted()).toEqual(["view 11", "view 12", "view 13", "view 14", "view 15"]);
  expect(world.github.count("list")).toBe(4);
});

it("第 2 条：一轮最多单问 20 张，多的算缺；接着刷新不多问，过了间隔再补，补齐了就不缺", async () => {
  const numbers = Array.from(Array(25).keys(), (index) => index + 1);
  const world = worldWith(...numbers.map((number) => oldIssue(number)));
  for (const number of numbers) world.startWork(number);
  const sources = await world.open();

  const first = await sources.load();
  await sources.load();
  expect(world.github.count("view")).toBe(20);
  expect(numbersOf(first.issueInfo)).toHaveLength(20);
  expect(first.issueInfo.gaps).toEqual([anyGithubGap]);

  world.nowMs += 2 * MINUTE_MS;
  const second = await sources.load();
  expect(world.github.count("view")).toBe(25);
  expect(second.issueInfo).toEqual(ok(expect.any(Array)));
  expect(numbersOf(second.issueInfo)).toEqual(numbers);
});

it("第 2 条：其中一张没问到，别的照列，缺口写原因；失败不留着，马上再查就再问", async () => {
  const world = worldWith(oldIssue(11), oldIssue(12));
  world.startWork(11);
  world.startWork(12);
  world.github.failWhen = ({ what }) => (what === "view 12" ? "timeout" : undefined);
  const sources = await world.open();
  const first = await sources.load();
  expect(numbersOf(first.issueInfo)).toEqual([11]);
  expect(first.issueInfo.gaps).toEqual([githubGap("timeout")]);

  world.github.failWhen = () => undefined;
  const second = await sources.load();
  expect(numbersOf(second.issueInfo)).toEqual([11, 12]);
  expect(second.issueInfo.gaps).toEqual([]);
  expect(world.github.count("view 11")).toBe(1);
});

it.each([
  { label: "在做的", mention: (world: OverviewWorld) => { world.startWork(12); } },
  { label: "组里正在做的", mention: (world: OverviewWorld) => { world.setGroups([{ groupId: "wg-12-abc123", issueNumber: 12 }]); } },
  { label: "排着的", mention: (world: OverviewWorld) => { world.setGroups([{ groupId: "wg-101-abc123", issueNumber: 101, issueQueue: [101, 12] }]); } },
])("补充七第 3 条：$label 那张 GitHub 说没有：认不出属于哪张大单，要写缺，再查一次也还写着", async ({ mention }) => {
  const world = worldWith({ number: 101, title: "进度总览" });
  mention(world);
  const sources = await world.open();
  for (const { issueInfo } of [await sources.load(), await sources.load()]) {
    expect(numbersOf(issueInfo)).toEqual([101]);
    expect(issueInfo.gaps).toEqual([anyGithubGap]);
  }
});

it("第 2 条：父单不在列表里，一路往上问到最上面那张", async () => {
  const world = worldWith(oldIssue(1, { children: [2] }), oldIssue(2, { parent: 1, children: [3] }), { number: 3, title: "最下面的", parent: 2 });
  world.startWork(3);
  const loaded = await world.load();
  expect([1, 2, 3].map((number) => infoOf(loaded, number)?.["parentNumber"])).toEqual([null, 1, 2]);
  expect(loaded.issueInfo.gaps).toEqual([]);
});

it("第 2 条：中间那张父单问不到，停在问得到的那层，写缺", async () => {
  const world = worldWith(oldIssue(1), oldIssue(2, { parent: 1 }), { number: 3, title: "最下面的", parent: 2 });
  world.startWork(3);
  world.github.failWhen = ({ what }) => (what === "view 2" ? "failed" : undefined);
  const { issueInfo } = await world.load();
  expect(numbersOf(issueInfo)).toEqual([3]);
  expect(issueInfo.gaps).toEqual([githubGap("failed")]);
});

it("第 2 条：大单下面早就关了的小单，和只在流水账里露面的项目，取不到就要写缺，不许悄悄没了", async () => {
  const world = worldWith({ number: 1, title: "大单", children: [2, 3] }, { number: 2, title: "开着的小单", parent: 1 }, oldIssue(3, { parent: 1 }));
  world.github.setIssues([{ number: 7, title: "看板上已经没有这个项目的 AI" }], OTHER_REMOTE);
  world.startWork(2);
  world.startWork(7, OTHER_PROJECT);
  const loaded = await world.load();
  expect(lostSilently(loaded, [1, 2, 3])).toEqual([]);
  expect(lostSilently(loaded, [7], OTHER_PROJECT)).toEqual([]);
});

it("第 3 条：等人核对的单，取最近一次标上的时间；事件多到要翻页也取得到，别的标签不算", async () => {
  const noise = Array.from({ length: 120 }, () => ({ event: "commented", at: ago(20 * HOUR_MS) }));
  const world = worldWith(
    { number: 1, title: "标过两次", labels: [REVIEW_LABEL], timeline: [labeled(ago(30 * HOUR_MS)), { event: "unlabeled", label: REVIEW_LABEL, at: ago(29 * HOUR_MS) }, ...noise, labeled(ago(5 * HOUR_MS)), labeled(ago(HOUR_MS), "bug")] },
    { number: 2, title: "没标", labels: ["bug"], timeline: [labeled(ago(HOUR_MS), "bug")] },
    { number: 3, title: "标了但关了", labels: [REVIEW_LABEL], state: "CLOSED", closedAt: ago(HOUR_MS), timeline: [labeled(ago(2 * HOUR_MS))] },
  );
  const { reviewIssues } = await world.load();
  const [review] = itemsOf(reviewIssues);
  expect(reviewIssues).toEqual(ok([{ projectId: PROJECT, number: 1, labeledAt: anyTime }]));
  expect(Date.parse(String(review?.["labeledAt"]))).toBe(Date.parse(ago(5 * HOUR_MS)));
  expect(world.github.calls.filter(({ what }) => /^timeline [23]$/u.test(what))).toEqual([]);
});

it("第 3 条：单子没动过，过了间隔也不再问时间；动过就再问", async () => {
  const review = { number: 1, title: "等核对", labels: [REVIEW_LABEL], updatedAt: ago(5 * HOUR_MS), timeline: [labeled(ago(5 * HOUR_MS))] };
  const world = worldWith(review);
  const sources = await world.open();
  await sources.load();
  const asked = world.github.count("timeline");
  world.nowMs += 2 * MINUTE_MS;
  expect((await sources.load()).reviewIssues).toMatchObject({ value: [{ number: 1, labeledAt: anyTime }], gaps: [] });
  expect(world.github.count("timeline")).toBe(asked);

  world.github.setIssues([{ ...review, updatedAt: ago(0), timeline: [...review.timeline, labeled(ago(0))] }]);
  world.nowMs += 2 * MINUTE_MS;
  const [again] = itemsOf((await sources.load()).reviewIssues);
  expect(Date.parse(String(again?.["labeledAt"]))).toBe(Date.parse(ago(0)));
});

it("第 3 条：时间没取到，单照列、时间写 null、带缺口；下次还会再问", async () => {
  const world = worldWith({ number: 1, title: "等核对", labels: [REVIEW_LABEL], timeline: [labeled(ago(HOUR_MS))] });
  world.github.failWhen = ({ what }) => (what.startsWith("timeline") ? "timeout" : undefined);
  const sources = await world.open();
  expect((await sources.load()).reviewIssues).toEqual(ok([{ projectId: PROJECT, number: 1, labeledAt: null }], githubGap("timeout")));
  world.github.failWhen = () => undefined;
  expect((await sources.load()).reviewIssues).toMatchObject({ value: [{ labeledAt: anyTime }], gaps: [] });
});

it("第 4 条：别的仓库的父单、小单不算，也不算缺；仓库名大小写不一样还是同一个", async () => {
  const world = worldWith(
    { number: 1, title: "大单", children: [2, "https://github.com/acme/gadgets/issues/3", "https://github.com/Acme/Widgets/issues/4"] },
    { number: 2, title: "父单在别处", parent: "https://github.com/acme/gadgets/issues/4" },
    { number: 4, title: "父单在这里", parent: "https://github.com/Acme/Widgets/issues/1" },
  );
  for (const issue of [1, 2, 4]) world.startWork(issue);
  const loaded = await world.load();
  expect(infoOf(loaded, 1)).toMatchObject({ childNumbers: [2, 4] });
  expect([infoOf(loaded, 2)?.["parentNumber"], infoOf(loaded, 4)?.["parentNumber"]]).toEqual([null, 1]);
  expect(loaded.issueInfo.gaps).toEqual([]);
  expect(world.github.count("view")).toBe(0);
});

it("第 4 条：小单没给全的，带缺口", async () => {
  const world = worldWith({ number: 1, title: "大单", children: [2], childrenTotal: 130 }, { number: 2, title: "小单", parent: 1 });
  world.startWork(2);
  const loaded = await world.load();
  expect(infoOf(loaded, 1)).toMatchObject({ childNumbers: [2] });
  expect(loaded.issueInfo.gaps).toEqual([anyGithubGap]);
});

it.each([
  { label: "本机的目录，没有仓库地址", id: "local:m1:0123456789abcdef", remote: null },
  { label: "地址在别的网站", id: PROJECT, remote: "gitlab.com/acme/widgets" },
])("第 5 条：不在 GitHub 上的项目（$label）不算缺，也不去问", async ({ id, remote }) => {
  const world = new OverviewWorld();
  world.projects = [{ id, name: "widgets" }];
  world.remotes = { [id]: remote };
  world.startWork(101, id);
  const { issueInfo, reviewIssues } = await world.load();
  expect([issueInfo, reviewIssues]).toEqual([ok([]), ok([])]);
  expect(world.github.calls).toEqual([]);
});

it("第 6 条：几个页面同时查，共用正在取的那一轮", async () => {
  const world = worldWith({ number: 101, title: "进度总览" }, oldIssue(11), { number: 5, title: "等核对", labels: [REVIEW_LABEL], timeline: [labeled(ago(HOUR_MS))] });
  world.startWork(11);
  const { promise, resolve } = Promise.withResolvers<undefined>();
  world.github.gate = promise;
  const sources = await world.open();
  const loading = [sources.load(), sources.load(), sources.load()];
  await expect.poll(() => world.github.count("list")).toBeGreaterThan(0);
  resolve(undefined);
  const [first, ...others] = await Promise.all(loading);
  expect(others).toEqual([first, first]);
  expect(["list open", "list closed", "view 11", "timeline 5"].map((what) => world.github.count(what))).toEqual([1, 1, 1, 1]);
});

const FAILURES: readonly { readonly label: string; readonly reason: string; readonly fail: (world: OverviewWorld) => void }[] = [
  { label: "两次都失败", reason: "not_logged_in", fail: ({ github }) => { github.failWhen = () => "not_logged_in"; } },
  { label: "回来的不成样子", reason: "failed", fail: ({ github }) => { github.answerWith = () => ({ message: "Server Error" }); } },
  { label: "补充九第 1 条：有远端的项目，仓库地址眼下认不出", reason: "failed", fail: (world) => { world.remotes = { [PROJECT]: null }; } },
  { label: "查仓库地址报错", reason: "failed", fail: (world) => { world.remotes = { [PROJECT]: new Error("boom") }; } },
];
function repair(world: OverviewWorld): void {
  world.github.failWhen = () => undefined;
  world.github.answerWith = () => undefined;
  world.remotes = { [PROJECT]: "github.com/acme/widgets" };
}

it.each(FAILURES)("第 6 条：第一次就没取到（$label），写缺和原因；失败不留着，马上再查就好了", async ({ reason, fail }) => {
  const world = worldWith({ number: 101, title: "进度总览" });
  fail(world);
  const sources = await world.open();
  const first = await sources.load();
  expect([itemsOf(first.issueInfo), itemsOf(first.reviewIssues)]).toEqual([[], []]);
  expect([first.issueInfo.gaps, first.reviewIssues.gaps]).toEqual([[githubGap(reason)], [githubGap(reason)]]);
  repair(world);
  expect((await sources.load()).issueInfo).toMatchObject({ ok: true, value: [{ number: 101 }], gaps: [] });
});

it.each(FAILURES)("第 6 条：手上有上一轮的，这轮没取到（$label）就先拿它用，同时写缺；好了就不缺", async ({ reason, fail }) => {
  const world = worldWith({ number: 101, title: "等核对", labels: [REVIEW_LABEL], timeline: [labeled(ago(HOUR_MS))] });
  const sources = await world.open();
  const before = await sources.load();
  world.nowMs += 2 * MINUTE_MS;
  fail(world);
  const stale = await sources.load();
  expect(stale.issueInfo).toEqual({ ...before.issueInfo, gaps: [githubGap(reason)] });
  expect(stale.reviewIssues).toEqual({ ...before.reviewIssues, gaps: [githubGap(reason)] });
  repair(world);
  expect((await sources.load()).issueInfo).toEqual(before.issueInfo);
});

it("第 6 条：只有最近关的那次没取到，也要写缺", async () => {
  const world = worldWith({ number: 101, title: "进度总览" });
  world.github.failWhen = ({ what }: GhCall) => (what === "list closed" ? "timeout" : undefined);
  expect((await world.load()).issueInfo.gaps).toEqual([githubGap("timeout")]);
});

it("两个项目：同号的单不混；一个取不到，只写它的缺口，另一个照常", async () => {
  const world = worldWith({ number: 101, title: "小部件的 101" });
  world.projects = [{ id: PROJECT, name: "widgets" }, { id: OTHER_PROJECT, name: "gadgets" }];
  world.github.setIssues([{ number: 101, title: "小工具的 101" }], OTHER_REMOTE);
  const both = await world.load();
  expect([infoOf(both, 101), infoOf(both, 101, OTHER_PROJECT)]).toMatchObject([{ title: "小部件的 101" }, { title: "小工具的 101" }]);
  expect(["github.com/acme/widgets", OTHER_REMOTE].map((remote) => world.github.count("list", remote))).toEqual([2, 2]);

  world.github.failWhen = ({ remote }) => (remote === OTHER_REMOTE ? "no_access" : undefined);
  const { issueInfo, reviewIssues } = await world.load();
  expect(itemsOf(issueInfo)).toMatchObject([{ projectId: PROJECT, title: "小部件的 101" }]);
  expect([issueInfo.gaps, reviewIssues.gaps]).toEqual([[githubGap("no_access", OTHER_PROJECT)], [githubGap("no_access", OTHER_PROJECT)]]);
});

it.each([
  { label: "早 30 秒", offsetMs: -30_000, closed: true },
  { label: "晚 30 秒", offsetMs: 30_000, closed: true },
  { label: "早 5 分钟（合入以后又打开的）", offsetMs: -5 * MINUTE_MS, closed: false },
])("第 7 条：合入时间比取 GitHub 的时间$label，GitHub 还说开着：当作已经关了是 $closed", async ({ offsetMs, closed }) => {
  const world = worldWith({ number: 101, title: "刚合入的" });
  const sources = await world.open();
  await sources.load();
  world.record("merged", 101, new Date(world.nowMs + offsetMs).toISOString(), { prNumber: 901 });
  world.nowMs += 40_000;
  expect(infoOf(await sources.load(), 101)).toMatchObject({ closed });
  expect(world.github.count("list"), "还没到间隔，不为这个多问").toBe(2);
});

it("守门：向 GitHub 问单号和套用合入时间都按项目过滤，不跨项目单问或误标已关", async () => {
  const world = worldWith(
    { number: 101, title: "小部件的 101" },
    oldIssue(555, { title: "只在小部件提到的旧单" }),
    oldIssue(666, { title: "小部件里同号的旧单" }),
  );
  world.projects = [{ id: PROJECT, name: "widgets" }, { id: OTHER_PROJECT, name: "gadgets" }];
  world.github.setIssues([
    { number: 101, title: "小工具的 101" },
    oldIssue(555, { title: "小工具里同号的旧单" }),
    oldIssue(666, { title: "只在小工具提到的旧单" }),
  ], OTHER_REMOTE);
  world.startWork(555, PROJECT);
  world.startWork(666, OTHER_PROJECT);
  world.record("merged", 101, ago(30_000), { prNumber: 901, projectId: PROJECT });

  const loaded = await world.load();

  expect(world.github.calls.filter(({ what, remote }) => what.startsWith("view ") && remote === "github.com/acme/widgets").map(({ what }) => what))
    .toEqual(["view 555"]);
  expect(world.github.calls.filter(({ what, remote }) => what.startsWith("view ") && remote === OTHER_REMOTE).map(({ what }) => what))
    .toEqual(["view 666"]);
  expect(infoOf(loaded, 101, PROJECT)).toMatchObject({ closed: true });
  expect(infoOf(loaded, 101, OTHER_PROJECT)).toMatchObject({ closed: false });
});

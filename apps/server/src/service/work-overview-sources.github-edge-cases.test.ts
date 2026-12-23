// 验收测试：#1418 第二段，进度总览问 GitHub 时少见的几种情况。编号对应 #1347 留言「第二段审查查出来的」（补充九）。
// 平常的规则在 work-overview-sources.github.test.ts。时间只看 world.nowMs，开头那一刻是整点。
import { expect, it } from "vitest";
import { REMOTE, flagOf, type FakeIssue } from "./work-overview-github-test-fixture.ts";
import {
  HOUR_MS, MINUTE_MS, PROJECT, REVIEW_LABEL, ago, githubGap, infoOf, itemsOf, labeled, numbersOf, ok, oldIssue, worldWith, type LoadedSource,
} from "./work-overview-sources-test-fixture.ts";

const anyGithubGap = githubGap(expect.any(String));
const range = (from: number, to: number): number[] => Array.from(Array(to - from + 1).keys(), (index) => from + index);
const toReview = (number: number, fields: Partial<FakeIssue> = {}): FakeIssue =>
  ({ number, title: "等核对", labels: [REVIEW_LABEL], updatedAt: ago(5 * HOUR_MS), timeline: [labeled(ago(6 * HOUR_MS))], ...fields });
/** 问到了标签时间的那几张。 */
const datedNumbers = (source: LoadedSource): number[] =>
  itemsOf(source).filter((item) => item["labeledAt"] !== null).map((item) => Number(item.number)).toSorted((left, right) => left - right);

it("补充九第 2 条：仓库改过名，登记的是旧名、返回的是新名：列表里的和单问的，大单小单都不丢", async () => {
  const world = worldWith(
    { number: 1, title: "大单", children: [2, 4] }, oldIssue(2, { parent: 1, children: [3] }), { number: 3, title: "在做的", parent: 2 },
    { number: 4, title: "没开工的", parent: 1 }, { number: 5, title: "父单在别处", parent: "https://github.com/acme/gadgets/issues/1" },
  );
  world.github.renamed.set(REMOTE, "github.com/acme/renamed");
  world.startWork(3);
  const loaded = await world.load();
  expect(range(1, 5).map((number) => infoOf(loaded, number)?.["parentNumber"])).toEqual([null, 1, 2, 1, null]);
  expect([infoOf(loaded, 1), infoOf(loaded, 2)]).toMatchObject([{ childNumbers: [2, 4] }, { childNumbers: [3] }]);
  expect(loaded.issueInfo.gaps).toEqual([]);
});

it("补充九第 6 条：时间线太长、翻不完的单，写 null 带缺口；没动过就不再问，动过才再问", async () => {
  const timeline = Array.from({ length: 5_000 }, () => labeled(ago(6 * HOUR_MS)));
  const world = worldWith(toReview(1, { timeline }));
  const sources = await world.open();
  const unknown = ok([{ projectId: PROJECT, number: 1, labeledAt: null }], anyGithubGap);
  expect((await sources.load()).reviewIssues).toEqual(unknown);
  const asked = world.github.count("timeline");
  for (const waitMs of [0, 10_000, 2 * MINUTE_MS, 2 * MINUTE_MS]) {
    world.nowMs += waitMs;
    expect((await sources.load()).reviewIssues).toEqual(unknown);
  }
  expect(world.github.count("timeline"), "没动过，不再问").toBe(asked);

  world.github.setIssues([toReview(1, { timeline, updatedAt: ago(0) })]);
  world.nowMs += 2 * MINUTE_MS;
  expect((await sources.load()).reviewIssues).toEqual(unknown);
  expect(world.github.count("timeline"), "动过了，再问").toBeGreaterThan(asked);
});

it("补充九第 7 条：标签时间一轮最多问 20 张，没轮到的写 null 带缺口；下一轮接着问没问到的", async () => {
  const world = worldWith(...range(1, 25).map((number) => toReview(number)));
  const sources = await world.open();
  const first = await sources.load();
  await sources.load();
  expect(world.github.count("timeline")).toBe(20);
  expect(numbersOf(first.reviewIssues)).toEqual(range(1, 25));
  expect(datedNumbers(first.reviewIssues)).toHaveLength(20);
  expect(first.reviewIssues.gaps).toEqual([anyGithubGap]);

  world.nowMs += 2 * MINUTE_MS;
  const second = await sources.load();
  expect(world.github.count("timeline")).toBe(25);
  expect(datedNumbers(second.reviewIssues)).toEqual(range(1, 25));
  expect(second.reviewIssues.gaps).toEqual([]);
});

it("补充九第 7 条：问失败的也算在 20 张里，一轮里查多少次都不超；好了以后接着补齐", async () => {
  const world = worldWith(...range(1, 25).map((number) => toReview(number)));
  world.github.failWhen = ({ what }) => (what.startsWith("timeline") ? "timeout" : undefined);
  const sources = await world.open();
  for (const waitMs of Array<number>(12).fill(1_000)) {
    expect((await sources.load()).reviewIssues.gaps).not.toEqual([]);
    world.nowMs += waitMs;
  }
  expect(world.github.count("timeline")).toBeLessThanOrEqual(20);

  world.github.failWhen = () => undefined;
  world.nowMs += 2 * MINUTE_MS;
  await sources.load();
  world.nowMs += 2 * MINUTE_MS;
  const { reviewIssues } = await sources.load();
  expect(datedNumbers(reviewIssues)).toEqual(range(1, 25));
  expect(reviewIssues.gaps).toEqual([]);
});

it("补充九第 7 条：先问还没问到过的，再问动过了要重问的", async () => {
  const world = worldWith(...range(1, 20).map((number) => toReview(number)));
  const sources = await world.open();
  await sources.load();
  world.github.setIssues([...range(1, 20).map((number) => toReview(number, { updatedAt: ago(0) })), ...range(21, 25).map((number) => toReview(number))]);
  world.nowMs += 2 * MINUTE_MS;
  const { reviewIssues } = await sources.load();
  expect(world.github.count("timeline")).toBe(40);
  expect(datedNumbers(reviewIssues)).toEqual(expect.arrayContaining(range(21, 25)));
  expect(datedNumbers(reviewIssues), "没轮到的不拿旧时间顶").toHaveLength(20);
  expect(reviewIssues.gaps).toEqual([anyGithubGap]);
});

it("补充九第 7 条：标签时间的 20 张和补问单子的 20 张分开算", async () => {
  const world = worldWith(...range(1, 20).map((number) => toReview(number)), ...range(101, 120).map((number) => oldIssue(number)));
  for (const number of range(101, 120)) world.startWork(number);
  const { issueInfo, reviewIssues } = await world.load();
  expect(["view", "timeline"].map((what) => world.github.count(what))).toEqual([20, 20]);
  expect([issueInfo.gaps, reviewIssues.gaps]).toEqual([[], []]);
});

it("补充九第 8 条：最近关的那次列表，同一小时里每轮参数一样，过了整点才变；往前取整，窗口边上的还在", async () => {
  const closedAt = ago(24 * HOUR_MS - 56 * MINUTE_MS);
  const world = worldWith({ number: 101, title: "窗口边上关的", state: "CLOSED", closedAt });
  world.record("merged", 101, closedAt, { prNumber: 901 });
  const sources = await world.open();
  const start = world.nowMs;
  for (const minutes of [5, 30, 55]) {
    world.nowMs = start + minutes * MINUTE_MS;
    expect(infoOf(await sources.load(), 101)).toMatchObject({ closed: true });
  }
  expect(world.github.count("view"), "一直在列表里，不用单问").toBe(0);
  world.nowMs = start + 65 * MINUTE_MS;
  await sources.load();
  const searches = world.github.calls.filter(({ what }) => what === "list closed").map(({ args }) => flagOf(args, "--search"));
  expect(searches).toEqual([searches[0], searches[0], searches[0], expect.not.stringContaining(searches[0] ?? "")]);
});

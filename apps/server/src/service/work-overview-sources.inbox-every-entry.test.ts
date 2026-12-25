// #1419：不管收件箱里是什么，下面几句永远成立（决定第 180 条）。
import { expect, it } from "vitest";
import { z } from "zod";
import { buildWorkOverview } from "./work-overview-build.ts";
import { REMOTE } from "./work-overview-github-test-fixture.ts";
import {
  HOUR_MS, MINUTE_MS, OTHER_PROJECT, OTHER_REMOTE, OverviewWorld, PROJECT, REVIEW_LABEL, ago, labeled, oldIssue,
} from "./work-overview-sources-test-fixture.ts";
import type { WorkOverviewInput } from "./work-overview-types.ts";

const GROUP = "wg-101-abc123";
const DONE_ISSUE = 101;
const OPEN_ISSUE = 102;

/** `none`：升级前留下的；`label`：断线期间只从标签补来的。 */
const SHAPES = ["ask-open", "ask-done", "ask-no-issue", "none", "label"] as const;
const BOXES = [GROUP, "dispatch"] as const;
const YES_NO = [false, true] as const;

interface Sample {
  readonly box: (typeof BOXES)[number];
  readonly shape: (typeof SHAPES)[number];
  readonly kind: "decide" | "done";
  readonly isFromLead: boolean;
  readonly isAnswered: boolean;
  readonly isSuperseded: boolean;
}

const SAMPLES: readonly Sample[] = BOXES.flatMap((box) => SHAPES.flatMap((shape) => (["decide", "done"] as const).flatMap((kind) =>
  YES_NO.flatMap((isFromLead) => YES_NO.flatMap((isAnswered) => YES_NO.map((isSuperseded) => ({ box, shape, kind, isFromLead, isAnswered, isSuperseded })))))));

const marker = (index: number): string => `第${String(index)}件`;

function entryOf({ shape, kind, isFromLead, isAnswered, isSuperseded }: Sample, index: number): Readonly<Record<string, unknown>> {
  const question = `${marker(index)} 删掉 /Users/alice/tmp 吗？`;
  const issueNumber = shape === "ask-done" ? DONE_ISSUE : shape === "ask-open" ? OPEN_ISSUE : null;
  return {
    id: `box2/t_lead#${String(index + 1)}`, seq: index + 1, time: ago(10 * MINUTE_MS), from: "m2:t_lead", role: isFromLead ? "lead" : "worker",
    kind, summary: question, links: [], read: false,
    ...(shape === "label" ? { recoveredFromLabel: true } : {}),
    ...(shape.startsWith("ask") ? {
      ask: {
        question, options: ["删", "不删"], recommendation: "不删", reason: "r", optionEffects: [null, null], version: 1, since: ago(HOUR_MS),
        fromLead: isFromLead, issueNumber, projectId: PROJECT,
      },
    } : {}),
    ...(isAnswered ? { answer: { at: ago(MINUTE_MS), by: { kind: "owner", terminalId: null }, text: "不删", via: "sent", deliveredTo: "m2:t_lead" } } : {}),
    ...(isSuperseded ? { supersededBy: "box2/t_lead#9999" } : {}),
  };
}

it("每一条要么不出现（答过、顶掉、不是要你定、组员问的），要么恰好出现一次；编号合规不重，不带机器名和家目录", async () => {
  const world = new OverviewWorld();
  world.machines = [{ code: "m2", name: "box2", state: "connected" }];
  // 一个刚开始等回答的 AI：它比哪一件都新，也要排在没记答复的前面。
  world.agents = [{ id: "m1:t_wait", statusSince: ago(MINUTE_MS) }];
  world.setGroups([{ groupId: GROUP, issueNumber: OPEN_ISSUE, completedIssues: [DONE_ISSUE], lead: "m2:t_lead" }]);
  world.github.setIssues([{ number: DONE_ISSUE, title: "做完的单" }, { number: OPEN_ISSUE, title: "在做的单" }]);
  for (const box of BOXES) {
    world.core.writeDocDirect(`oin-${box}`, { groupId: box, entries: SAMPLES.flatMap((sample, index) => sample.box === box ? [entryOf(sample, index)] : []) });
  }

  const { waiting } = buildWorkOverview(z.custom<WorkOverviewInput>().parse(await world.load()));
  if (waiting.status !== "ok") throw new Error("waiting unavailable");
  expect(waiting.gaps).toEqual([]);

  const shown = SAMPLES.flatMap((sample, index) =>
    sample.kind === "decide" && !sample.isAnswered && !sample.isSuperseded && (sample.box === "dispatch" || sample.isFromLead)
      ? [{ ...sample, mark: marker(index) }] : []);
  const marks = (rows: readonly { readonly question: string | null }[]): string[] => rows.map((row) => row.question?.split(" ")[0] ?? "").toSorted();
  const expected = (keep: (sample: Sample) => boolean): string[] => shown.filter(keep).map(({ mark }) => mark).toSorted();

  const reports = waiting.items.filter(({ id }) => id.startsWith("report/"));
  expect(waiting.items.length - reports.length).toBe(1);

  expect(marks(reports)).toEqual(expected(({ shape }) => shape !== "none"));
  expect(marks(waiting.beforeUpdate)).toEqual(expected(({ shape }) => shape === "none"));
  expect(marks(reports.filter((item) => item.unrecorded))).toEqual(expected(({ box, shape }) => box === GROUP && shape === "ask-done"));
  const firstUnrecorded = waiting.items.findIndex((item) => item.unrecorded);
  expect(waiting.items.slice(firstUnrecorded).filter((item) => !item.unrecorded)).toEqual([]);

  const ids = [...reports, ...waiting.beforeUpdate].map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.filter((id) => !/^report\/[A-Za-z0-9_-]+$/u.test(id))).toEqual([]);
  expect(JSON.stringify(waiting)).not.toMatch(/box2|\/Users\//u);
});

it("收件箱读不出来时记的日志不带路径、机器名和原话", async () => {
  const world = new OverviewWorld();
  world.setGroups([{ groupId: GROUP, issueNumber: OPEN_ISSUE, lead: "m1:t_lead" }]);
  world.docErrors.set(`oin-${GROUP}`, new Error("/Users/alice/tmp on box2: 删掉吗？"));

  await world.load();

  const logged = JSON.stringify(world.logged);
  expect(logged).toContain("unreadable_inbox");
  expect(logged).not.toMatch(/box2|\/Users\/|删掉/u);
});

function reportEntry(id: string, fields: Readonly<Record<string, unknown>>, ask: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return {
    id, seq: 1, time: ago(10 * MINUTE_MS), from: "m1:t_lead", role: "lead", kind: "decide", summary: "s", links: [], read: false,
    ask: {
      question: "q", options: ["a", "b"], recommendation: "a", reason: "r", optionEffects: [null, null], version: 1, since: ago(HOUR_MS),
      fromLead: true, issueNumber: null, projectId: PROJECT, ...ask,
    },
    ...fields,
  };
}

it("只在收件箱提到的单不占在做、排队的补问配额，也不沿父子展开", async () => {
  const world = new OverviewWorld();
  const workNumbers = Array.from(Array(20).keys(), (index) => index + 1);
  world.setGroups([{ groupId: GROUP, issueNumber: 1, lead: "m1:t_lead" }]);
  world.github.setIssues([...workNumbers.map((number) => oldIssue(number)), oldIssue(901)]);
  for (const number of workNumbers) world.startWork(number);
  world.core.writeDocDirect(`oin-${GROUP}`, { groupId: GROUP, entries: [reportEntry("t_lead#1", {}, { issueNumber: 901 })] });

  const loaded = await world.load();
  expect(world.github.count("view")).toBe(20);
  expect(world.github.count("view 901")).toBe(0);
  expect(loaded.issueInfo.gaps).toEqual([]);

  const familyWorld = new OverviewWorld();
  familyWorld.setGroups([{ groupId: GROUP, issueNumber: 102, completedIssues: [101], lead: "m1:t_lead" }]);
  familyWorld.github.setIssues([{ number: 102, title: "在做" }, oldIssue(100), oldIssue(101, { parent: 100 })]);
  familyWorld.core.writeDocDirect(`oin-${GROUP}`, { groupId: GROUP, entries: [reportEntry("t_lead#1", {}, { issueNumber: 101 })] });
  await familyWorld.load();
  expect(familyWorld.github.calls.filter(({ what }) => what.startsWith("view")).map(({ what }) => what)).toEqual(["view 101"]);
});

it("收件箱单缺失、失败或所在项目仅收件箱提到时：不污染在做、排队、等核对缺口，且仅收件箱项目不读时间线", async () => {
  const world = new OverviewWorld();
  world.setGroups([{ groupId: GROUP, issueNumber: 102, completedIssues: [101, 404, 500], lead: "m1:t_lead" }]);
  world.github.setIssues([{ number: 102, title: "在做" }, oldIssue(500)]);
  world.github.setIssues([{ number: 12, title: "别的项目等核对", labels: [REVIEW_LABEL], timeline: [labeled(ago(HOUR_MS))] }], OTHER_REMOTE);
  world.github.failWhen = ({ what, remote }) => (remote === OTHER_REMOTE ? undefined : what === "view 500" ? "timeout" : undefined);
  world.core.writeDocDirect(`oin-${GROUP}`, {
    groupId: GROUP,
    entries: [
      reportEntry("t_lead#1", {}, { issueNumber: 404 }),
      reportEntry("t_lead#2", { seq: 2 }, { issueNumber: 500 }),
    ],
  });
  world.core.writeDocDirect("oin-dispatch", {
    groupId: "dispatch",
    entries: [reportEntry("t_dispatch#1", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId: OTHER_PROJECT, issueNumber: 12 })],
  });

  const loaded = await world.load();
  const overview = buildWorkOverview(z.custom<WorkOverviewInput>().parse(loaded));
  expect(overview.inProgress.gaps).toEqual([]);
  expect(overview.queued.gaps).toEqual([]);
  expect(loaded.reviewIssues.gaps).toEqual([]);
  expect(loaded.reviewIssues.value).toEqual([]);
  expect(world.github.count("timeline", OTHER_REMOTE)).toBe(0);

  const failingWorld = new OverviewWorld();
  failingWorld.setGroups([{ groupId: GROUP, issueNumber: 102, lead: "m1:t_lead" }]);
  failingWorld.github.setIssues([{ number: 102, title: "在做" }]);
  failingWorld.github.failWhen = ({ remote }) => (remote === OTHER_REMOTE ? "not_logged_in" : undefined);
  failingWorld.core.writeDocDirect("oin-dispatch", {
    groupId: "dispatch",
    entries: [reportEntry("t_dispatch#1", { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId: OTHER_PROJECT, issueNumber: 12 })],
  });
  const failedLoaded = await failingWorld.load();
  const failedOverview = buildWorkOverview(z.custom<WorkOverviewInput>().parse(failedLoaded));
  expect(failedOverview.inProgress.gaps).toEqual([]);
  expect(failedOverview.queued.gaps).toEqual([]);
  expect(failedLoaded.reviewIssues.gaps).toEqual([]);
});

it("收件箱单问单名按项目过滤，同一张单提几次只问一次", async () => {
  const world = new OverviewWorld();
  world.github.setIssues([oldIssue(101), oldIssue(12)]);
  world.github.setIssues([oldIssue(101), oldIssue(12)], OTHER_REMOTE);
  const fromDispatch = (id: string, projectId: string, issueNumber: number): Readonly<Record<string, unknown>> =>
    reportEntry(id, { from: "m1:t_dispatch", role: "dispatcher" }, { fromLead: false, projectId, issueNumber });
  world.core.writeDocDirect("oin-dispatch", {
    groupId: "dispatch",
    entries: [
      fromDispatch("t_dispatch#1", PROJECT, 101), fromDispatch("t_dispatch#2", PROJECT, 101), fromDispatch("t_dispatch#3", OTHER_PROJECT, 12),
    ],
  });

  await world.load();

  const views = world.github.calls.filter(({ what }) => what.startsWith("view")).map(({ remote, what }) => `${remote} ${what}`);
  expect(views.toSorted()).toEqual([`${OTHER_REMOTE} view 12`, `${REMOTE} view 101`]);
});

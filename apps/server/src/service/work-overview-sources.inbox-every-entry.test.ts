// #1419：不管收件箱里是什么，下面几句永远成立（决定第 180 条）。
import { expect, it } from "vitest";
import { z } from "zod";
import { buildWorkOverview } from "./work-overview-build.ts";
import { HOUR_MS, MINUTE_MS, OverviewWorld, PROJECT, ago } from "./work-overview-sources-test-fixture.ts";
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

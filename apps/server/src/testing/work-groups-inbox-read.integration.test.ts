// 收件箱的条目什么时候算办完、清掉，重启后还报不报：只看上报的返回、等的一方拿到什么、对接真收下什么、收件箱条数和未读数。
// 「对方收到」：wait-all 是等的一方拿到了返回，推送是对接那边真收下了；推送失败、wait-all 中途断开都算没送到。
// 什么时候标、标在哪里不在这里定：断言之前都留出几轮巡检。听 wait-all 的用例里没有对接在线，听对接的用例里没人调 wait-all。
import { WORK_GROUP_INBOX_READ_RETENTION as RETENTION } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCleanups, LEAD, startGroup } from "./work-groups-805-test-fixture.ts";
import { queueState } from "./work-groups-queue-1098-test-fixture.ts";
import {
  LIAISON, MEMBER, OTHER, WAKE_DELAY_MS, advance, openScene, settle, useSceneClock, type InboxScene,
} from "./work-groups-inbox-read-test-fixture.ts";

beforeEach(useSceneClock);
afterEach(async () => {
  await runCleanups();
  vi.useRealTimers();
});

interface Path {
  readonly path: string;
  readonly liaisonOnline: boolean;
  /** 听几轮，再留出几轮巡检。 */
  readonly listen: (scene: InboxScene) => Promise<void>;
  readonly heard: (scene: InboxScene) => readonly string[];
}

const WAIT_ALL: Path = {
  path: "wait-all", liaisonOnline: false, heard: (scene) => scene.heardByWaitAll(),
  listen: async (scene) => {
    for (let round = 0; round < 3; round += 1) await scene.waitAll();
    await scene.patrol();
  },
};
const PUSH: Path = { path: "对接推送", liaisonOnline: true, heard: (scene) => scene.heardByLiaison(), listen: (scene) => scene.patrol(4) };
const PATHS = [WAIT_ALL, PUSH];

const EXTRA = 5;
const TOTAL = RETENTION + EXTRA + 1;

function tagOf(seq: number): string {
  return `work-${String(seq).padStart(3, "0")}`;
}

function range(from: number, to: number): number[] {
  return [...Array(to - from + 1).keys()].map((i) => from + i);
}

function memberIds(from: number, to: number): string[] {
  return range(from, to).map((seq) => `${MEMBER}#${String(seq)}`);
}

function count(texts: readonly string[], needle: string): number {
  return texts.filter((text) => text.includes(needle)).length;
}

/** MEMBER 连报 TOTAL 次，每次负责人都叫到了；最后一次之前、之后各让 `path` 听一遍。 */
async function memberReportsPastRetention(scene: InboxScene, path: Path): Promise<void> {
  for (const seq of range(1, TOTAL)) {
    if (seq === TOTAL) await path.listen(scene);
    expect(await scene.report(MEMBER, seq, tagOf(seq)), `第 ${String(seq)} 次上报应当收下`).toMatchObject({ ok: true, output: { deduplicated: false } });
  }
  await path.listen(scene);
}

function expectOldOnesCleared(scene: InboxScene): void {
  const kept = scene.entryIds().filter((id) => id.startsWith(`${MEMBER}#`));
  expect(kept.length, `报了 ${String(TOTAL)} 次、都办完也都送到了，收件箱里应当只留最近 ${String(RETENTION)} 条上下`).toBeLessThanOrEqual(RETENTION + 1);
  expect(kept, "清掉的是最早的").not.toEqual(expect.arrayContaining(memberIds(1, 1)));
  expect(kept, "最近的都还在").toEqual(expect.arrayContaining(memberIds(TOTAL - RETENTION + 1, TOTAL)));
}

describe.each(PATHS)("连报超过保留条数，经$path", (path) => {
  it("#1386 第1条：办完也送到的，旧的被清掉、最近的留着，未读数降到 0", async () => {
    const scene = await openScene(path.liaisonOnline);
    await memberReportsPastRetention(scene, path);
    expect(path.heard(scene), "前提：每一条都送到了").toHaveLength(TOTAL);
    expectOldOnesCleared(scene);
    expect(await scene.unreadCount()).toBe(0);
  });

  it("#1386 第1条：负责人都叫到了、但一条都没送到，再多也一条不清", async () => {
    const scene = await openScene(path.liaisonOnline);
    scene.sends.refuse(LIAISON, "report");
    for (const seq of range(1, TOTAL)) await scene.report(MEMBER, seq, tagOf(seq));
    await scene.patrol(4);
    expect(path.heard(scene), "前提：一条都没送到").toEqual([]);
    expect(scene.entryIds()).toEqual(memberIds(1, TOTAL));
  });

  it("#1386 第1条：最早一条报出去了但负责人没叫到，后面的清了它也不清；同一次重发照旧叫醒负责人", async () => {
    const scene = await openScene(path.liaisonOnline);
    scene.sends.refuse(LEAD, "work-early");
    expect(await scene.report(OTHER, 1, "work-early"), "前提：负责人没叫到").toMatchObject({ ok: false });
    await memberReportsPastRetention(scene, path);
    expect(count(path.heard(scene), "work-early"), "前提：已经报出去").toBe(1);
    expectOldOnesCleared(scene);
    expect(scene.entryIds()).toContain(`${OTHER}#1`);
    expect(await scene.unreadCount(), "只剩没办完的那条").toBe(1);
    scene.sends.reset();
    expect(await scene.report(OTHER, 1, "work-early")).toMatchObject({ ok: true, output: { deduplicated: false } });
    expect(count(scene.leadTexts(), "work-early")).toBe(1);
  });

  it("#1386 第1条：最早一条只有占位、报出去了，后面的清了它也不清；请求终于来了照旧收下、叫醒负责人", async () => {
    const scene = await openScene(path.liaisonOnline);
    await scene.labelArrives(OTHER, 1);
    await advance(WAKE_DELAY_MS);
    await path.listen(scene);
    expect(path.heard(scene), "前提：占位已经报出去").toHaveLength(1);
    await memberReportsPastRetention(scene, path);
    expectOldOnesCleared(scene);
    expect(scene.entryIds()).toContain(`${OTHER}#1`);
    expect(await scene.report(OTHER, 1, "work-early")).toMatchObject({ ok: true, output: { deduplicated: false } });
    expect(count(scene.leadTexts(), "work-early")).toBe(1);
  });
});

it("#1386 第1条：最早一条推给对接失败，后面推成的清了，它一条不清", async () => {
  const scene = await openScene(true);
  scene.sends.refuse(LIAISON, "work-early");
  await scene.report(OTHER, 1, "work-early");
  await memberReportsPastRetention(scene, PUSH);
  expectOldOnesCleared(scene);
  expect(scene.entryIds()).toContain(`${OTHER}#1`);
});

const RESENDERS = [
  { who: "只报过这一次的组员", from: OTHER, tag: "work-other" },
  { who: "换过单的负责人", from: LEAD, tag: "work-lead", issueNumber: 101 },
  { who: "后面又报过很多次的组员", from: MEMBER, tag: tagOf(1) },
];

describe("清掉以后又来", () => {
  it.each(RESENDERS)("#1386 第2条：$who 把清掉的那次原样重发，重启前后各一次，都认得出办过：不叫醒、不换单、不误拒、不多一条", async ({ from, tag, issueNumber }) => {
    const scene = await openScene(false);
    await scene.report(OTHER, 1, "work-other");
    expect(await scene.report(LEAD, 1, "work-lead", 101), "前提：换单成功").toMatchObject({ ok: true, output: { queueAdvanced: { nextIssue: 102 } } });
    await memberReportsPastRetention(scene, WAIT_ALL);
    expect(scene.entryIds(), "前提：那一条已经清掉").not.toContain(`${from}#1`);
    const before = { queue: queueState(scene.qh, scene.groupId), ids: scene.entryIds(), leadTexts: scene.leadTexts() };
    const resend = async (when: string): Promise<void> => {
      await scene.labelArrives(from, 1);
      expect(await scene.report(from, 1, tag, issueNumber), when).toMatchObject({ ok: true, output: { deduplicated: true } });
      await advance(WAKE_DELAY_MS);
      await WAIT_ALL.listen(scene);
      expect({ queue: queueState(scene.qh, scene.groupId), ids: scene.entryIds(), leadTexts: scene.leadTexts() }, when).toEqual(before);
    };
    await resend("重启前重发");
    await scene.restart();
    await resend("重启后重发");
    expect(count(scene.heardByWaitAll(), tag), "等的一方也只听到最初那一次").toBe(1);
  });

  it("#1386 第2条：被拒过的那一号，中间别人报了很多次、后台也重启过，改对重报仍收得下，只叫醒、只报一次", async () => {
    const scene = await openScene(false);
    await scene.labelArrives(OTHER, 1);
    expect(await scene.report(OTHER, 1, "work-wrong", 999), "前提：单号不对被拒").toMatchObject({ ok: false, code: "INVALID_INPUT" });
    await memberReportsPastRetention(scene, WAIT_ALL);
    await scene.restart();
    expect(await scene.report(OTHER, 1, "work-fixed")).toMatchObject({ ok: true, output: { deduplicated: false } });
    await WAIT_ALL.listen(scene);
    expect(scene.entryIds().filter((id) => id === `${OTHER}#1`)).toHaveLength(1);
    expect(count(scene.leadTexts(), "work-fixed")).toBe(1);
    expect(count(scene.heardByWaitAll(), "work-fixed")).toBe(1);
  });
});

describe.each(PATHS)("正式的经 $path 送到以后，后台重启", (sentBy) => {
  it.each(PATHS)("#1386 第3条：$path 不再报", async (after) => {
    const scene = await openScene(sentBy.liaisonOnline);
    await scene.report(MEMBER, 1, "work-sent");
    await sentBy.listen(scene);
    expect(count(sentBy.heard(scene), "work-sent"), "前提：重启前送到了一次").toBe(1);
    const before = count(after.heard(scene), "work-sent");
    await scene.restart(after.liaisonOnline && !sentBy.liaisonOnline ? () => scene.liaisonComesOnline() : undefined);
    await after.listen(scene);
    expect(count(after.heard(scene), "work-sent") - before, "重启后又报了几次").toBe(0);
  });

  it("#1386 第3条：前一条送到、后一条没送到，重启后只报后一条，只报一次", async () => {
    const scene = await openScene(sentBy.liaisonOnline);
    await scene.report(MEMBER, 1, "work-sent");
    await sentBy.listen(scene);
    scene.sends.refuse(LIAISON, "work-lost");
    await scene.report(MEMBER, 2, "work-lost");
    await scene.patrol(3);
    expect(count(sentBy.heard(scene), "work-lost"), "前提：后一条没送到").toBe(0);
    await scene.restart();
    await sentBy.listen(scene);
    expect(count(sentBy.heard(scene), "work-lost")).toBe(1);
    expect(count(sentBy.heard(scene), "work-sent")).toBe(1);
  });
});

/** 每一种没送到：上报来了，但等的一方、对接都没拿到。 */
const LOST = [
  { why: "没人在等", path: WAIT_ALL, lose: async (scene: InboxScene) => { await scene.report(MEMBER, 1, "work-lost"); } },
  {
    why: "wait-all 挂着时断开，上报才到", path: WAIT_ALL,
    lose: async (scene: InboxScene) => {
      const caller = new AbortController();
      const hanging = scene.waitAll(caller.signal);
      await settle();
      caller.abort();
      expect(await hanging).toBe(0);
      await scene.report(MEMBER, 1, "work-lost");
    },
  },
  {
    why: "上报已到，wait-all 还没返回就断开", path: WAIT_ALL,
    lose: async (scene: InboxScene) => {
      await scene.report(MEMBER, 1, "work-lost");
      const caller = new AbortController();
      const cut = scene.waitAll(caller.signal);
      caller.abort();
      expect(await cut).toBe(0);
    },
  },
  {
    why: "推给对接失败", path: PUSH,
    lose: async (scene: InboxScene) => {
      scene.sends.refuse(LIAISON, "work-lost");
      await scene.report(MEMBER, 1, "work-lost");
    },
  },
  { why: "当时没有对接在线", path: { ...PUSH, liaisonOnline: false }, lose: async (scene: InboxScene) => { await scene.report(MEMBER, 1, "work-lost"); } },
];

it.each(LOST)("#1386 第3条：没送到的（$why），重启后照旧报到，只报一次", async ({ path, lose }) => {
  const scene = await openScene(path.liaisonOnline);
  await lose(scene);
  await scene.patrol(3);
  expect(path.heard(scene), "前提：没送到").toEqual([]);
  await scene.restart(path.path === PUSH.path && !path.liaisonOnline ? () => scene.liaisonComesOnline() : undefined);
  await path.listen(scene);
  expect(count(path.heard(scene), "work-lost")).toBe(1);
});

it("#1386 第3条：占位正推给对接时正式那句到了，占位送到不算正式的送到：重启后正式的照旧报到，只报一次", async () => {
  const scene = await openScene(true);
  const release = scene.sends.hold(LIAISON);
  await scene.labelArrives(OTHER, 1);
  await advance(WAKE_DELAY_MS);
  await scene.patrol();
  expect(await scene.report(OTHER, 1, "work-formal")).toMatchObject({ ok: true });
  release();
  await scene.patrol();
  await scene.restart();
  await PUSH.listen(scene);
  expect(count(scene.heardByLiaison(), "work-formal"), `对接一共收到 ${JSON.stringify(scene.heardByLiaison())}`).toBe(1);
});

describe.each(PATHS)("只有占位、请求一直没来，经$path", (path) => {
  it.each([
    { when: "还在等着叫醒负责人", beforeRestartMs: 0 },
    { when: "已经叫醒负责人、但没送到", beforeRestartMs: WAKE_DELAY_MS },
  ])("#1386 第4条：$when，后台重启，重启后照旧报得出来，只报一次", async ({ beforeRestartMs }) => {
    const scene = await openScene(path.liaisonOnline);
    scene.sends.refuse(LIAISON, "report");
    await scene.labelArrives(OTHER, 1);
    await advance(beforeRestartMs);
    await scene.patrol();
    expect(path.heard(scene), "前提：没送到").toEqual([]);
    await scene.restart();
    await advance(WAKE_DELAY_MS);
    await path.listen(scene);
    expect(path.heard(scene)).toHaveLength(1);
  });
});

const OLD_FINISHED = RETENTION * 2 + 20;
/** 升级前最后一次上报被拒过的组员：序号推到了，收件箱里没有那一条。 */
const OLD_REFUSED = "m1:t7";
const OLD_UNTOLD = "work-untold";
const OLD_PLACEHOLDER = "Recovered done report #2";

/** 照现在线上的样子写：全是未读。最早两条没办完（一条负责人没叫到，一条只有占位），后面一长串 MEMBER 的都办完了。 */
function writeOldInbox(scene: InboxScene): void {
  const time = new Date(Date.now() - 3_600_000).toISOString();
  const entry = (from: string, seq: number, summary: string): Readonly<Record<string, unknown>> => ({
    id: `${from.slice(3)}#${String(seq)}`, seq, time, from, role: "worker", kind: "done", summary, links: [], read: false,
  });
  scene.qh.core.writeDocDirect(scene.inboxDoc, {
    groupId: scene.groupId,
    entries: [
      entry(LEAD, 1, `done ${OLD_UNTOLD}`), { ...entry(OTHER, 2, `${OLD_PLACEHOLDER} from ${OTHER}`), recoveredFromLabel: true },
      ...range(1, OLD_FINISHED).map((seq) => entry(MEMBER, seq, `done ${tagOf(seq)}`)),
    ],
  });
  const roster = `owg-${scene.groupId}`;
  const members = [{ id: MEMBER, seq: OLD_FINISHED }, { id: OTHER, seq: 2 }, { id: OLD_REFUSED, seq: 1 }].map(({ id, seq }) => ({ terminalId: id, address: id.slice(3), role: "worker", deliveredReportSeq: seq }));
  scene.qh.core.writeDocDirect(roster, { ...Object(scene.qh.core.readDoc(roster).value), members });
}

it("#1386 第5条：升级前被拒过的那一号，升级后改对重报仍收得下", async () => {
  const scene = await openScene(false);
  await scene.restart(() => { writeOldInbox(scene); });
  await WAIT_ALL.listen(scene);
  expect(await scene.report(OLD_REFUSED, 1, "work-fixed")).toMatchObject({ ok: true, output: { deduplicated: false } });
  expect(count(scene.leadTexts(), "work-fixed")).toBe(1);
});

describe.each(PATHS)("从没标过已读的老收件箱，升级后第一次起来，经$path", (path) => {
  it("#1386 第5条：没办完的都报得出来、一条不丢，新的上报照常收下", async () => {
    const scene = await openScene(path.liaisonOnline);
    await scene.restart(() => { writeOldInbox(scene); });
    await path.listen(scene);
    expect(await scene.report(MEMBER, OLD_FINISHED + 1, "work-new")).toMatchObject({ ok: true, output: { deduplicated: false } });
    await path.listen(scene);
    for (const text of [OLD_UNTOLD, OLD_PLACEHOLDER, "work-new"]) expect(count(path.heard(scene), text), text).toBe(1);
    expect(scene.entryIds()).toEqual(expect.arrayContaining([`${LEAD}#1`, `${OTHER}#2`]));
  });

  it("#1386 第5条：这个组的收件箱一直写不进去，后台照样起得来，没办完的照报，别的组照常收、照常报", async () => {
    const scene = await openScene(path.liaisonOnline);
    const otherLead = "m1:t2";
    await scene.qh.core.addTerminal(otherLead, { "orca.role": "lead" });
    await scene.restart(() => {
      writeOldInbox(scene);
      scene.qh.core.conflictForever(scene.inboxDoc);
    });
    await path.listen(scene);
    for (const text of [OLD_UNTOLD, OLD_PLACEHOLDER]) expect(count(path.heard(scene), text), text).toBe(1);
    const { groupId } = await startGroup(scene.server, otherLead);
    expect(await scene.report(otherLead, 1, "work-elsewhere", undefined, groupId)).toMatchObject({ ok: true });
    await path.listen(scene);
    expect(count(path.heard(scene), "work-elsewhere")).toBe(1);
  });
});

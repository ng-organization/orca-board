// 对接不在、或者那句没送出去的时候来的上报，之后还推不推、推几次：只看对接真收下什么、wait-all 拿到什么。
// 什么时候补（对接一上线就补，还是等下一轮巡检）不在这里定：断言之前都留出几轮巡检。时间全由假时钟拨动。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import { LIAISON, MEMBER, OTHER, openScene, settle, useSceneClock, type InboxScene } from "./work-groups-inbox-read-test-fixture.ts";

const NEW_LIAISON = "m1:t10";
const ROUNDS = 4;

beforeEach(useSceneClock);
afterEach(async () => {
  await runCleanups();
  vi.useRealTimers();
});

/** 每句话里带的是哪一次上报，照收到的先后排；多一次、少一次、次序变了都看得出来。 */
function tags(texts: readonly string[]): string[] {
  return texts.map((text) => /work-[a-z0-9]+/u.exec(text)?.[0] ?? text);
}

function got(scene: InboxScene): string[] {
  return tags(scene.heardByLiaison());
}

function gotByNewLiaison(scene: InboxScene): string[] {
  return tags(scene.qh.core.sendsTo(NEW_LIAISON).map((send) => send.text).filter((text) => text.includes("] report [")));
}

async function newLiaisonComesOnline(scene: InboxScene): Promise<void> {
  await scene.qh.core.addTerminal(NEW_LIAISON, { "orca.role": "liaison" });
  await settle();
}

async function reportAndPatrol(scene: InboxScene, from: string, seq: number, tag: string): Promise<void> {
  expect(await scene.report(from, seq, tag), `前提：${tag} 收下了`).toMatchObject({ ok: true });
  await scene.patrol(ROUNDS);
}

const LEAVING = [
  { how: "终端退出了、还在列表里", leave: (scene: InboxScene) => scene.qh.core.finish(LIAISON) },
  { how: "终端从列表里没了", leave: (scene: InboxScene) => scene.qh.core.remove(LIAISON) },
];

/** 对接在的时候收到 work-old，走了以后来了 work-missed，巡检扫过；`restart` 时后台再重启一次、又扫过一轮。 */
async function oneSentOneMissed(leave: (scene: InboxScene) => Promise<void>, restart: boolean): Promise<InboxScene> {
  const scene = await openScene(true);
  await reportAndPatrol(scene, MEMBER, 1, "work-old");
  expect(got(scene), "前提：对接在的时候收到了").toEqual(["work-old"]);
  await leave(scene);
  await reportAndPatrol(scene, MEMBER, 2, "work-missed");
  if (restart) {
    await scene.restart();
    await scene.patrol(ROUNDS);
  }
  expect(got(scene), "前提：对接不在，没有多收到").toEqual(["work-old"]);
  return scene;
}

describe("后台重启", () => {
  it("#1480 第1条：巡检先扫过、对接才上线，那条上报正好收到 1 次", async () => {
    const scene = await openScene(false);
    await reportAndPatrol(scene, MEMBER, 1, "work-late");
    await scene.restart();
    await scene.patrol(ROUNDS);
    expect(got(scene), "前提：对接还没上线").toEqual([]);
    await scene.liaisonComesOnline();
    await scene.patrol(ROUNDS);
    expect(got(scene)).toEqual(["work-late"]);
  });

  it("#1480 第2条：对接先上线、巡检才扫，收到 1 次，不多推", async () => {
    const scene = await openScene(false);
    await reportAndPatrol(scene, MEMBER, 1, "work-late");
    await scene.restart(() => scene.liaisonComesOnline());
    await scene.patrol(ROUNDS);
    expect(got(scene)).toEqual(["work-late"]);
  });
});

it("#1480 第2条：后台没重启、对接一直在，来一条收到 1 次，不多推", async () => {
  const scene = await openScene(true);
  await reportAndPatrol(scene, MEMBER, 1, "work-first");
  await reportAndPatrol(scene, OTHER, 1, "work-second");
  expect(got(scene)).toEqual(["work-first", "work-second"]);
});

describe.each(LEAVING)("对接掉线（$how）", ({ leave }) => {
  it.each([
    { when: "后台没重启", restart: false },
    { when: "中间后台重启过", restart: true },
  ])("#1480 第3条：再上线，收到过的不重推，没收到的补 1 次（$when）", async ({ restart }) => {
    const scene = await oneSentOneMissed(leave, restart);
    await scene.liaisonComesOnline();
    await scene.patrol(ROUNDS);
    expect(got(scene)).toEqual(["work-old", "work-missed"]);
  });

  it.each([
    { when: "后台没重启", restart: false },
    { when: "中间后台重启过", restart: true },
  ])("#1480 第4条：换了新对接，没推成的补给新的 1 次，推到过旧对接的不再推（$when）", async ({ restart }) => {
    const scene = await oneSentOneMissed(leave, restart);
    await newLiaisonComesOnline(scene);
    await scene.patrol(ROUNDS);
    expect(gotByNewLiaison(scene)).toEqual(["work-missed"]);
    expect(got(scene), "走了的旧对接不再收到").toEqual(["work-old"]);
  });
});

it("#1480 第5条：后台一直开着，对接不在时来的上报，后来上线补 1 次；补过以后掉线再上线、换新对接都不再推", async () => {
  const scene = await openScene(false);
  await reportAndPatrol(scene, MEMBER, 1, "work-late");
  await scene.liaisonComesOnline();
  await scene.patrol(ROUNDS);
  expect(got(scene)).toEqual(["work-late"]);
  await scene.qh.core.remove(LIAISON);
  await scene.patrol(ROUNDS);
  await scene.liaisonComesOnline();
  await newLiaisonComesOnline(scene);
  await scene.patrol(ROUNDS);
  expect(got(scene), "补过的不再推").toEqual(["work-late"]);
  expect(gotByNewLiaison(scene), "补过的也不再推给新对接").toEqual([]);
});

it("#1480 第6条：对接在但那句没送出去，会再试，成了就不再推；同一轮送成的那条不重推", async () => {
  const scene = await openScene(true);
  scene.sends.refuse(LIAISON, "work-failed");
  await reportAndPatrol(scene, MEMBER, 1, "work-failed");
  await reportAndPatrol(scene, OTHER, 1, "work-fine");
  expect(got(scene), "前提：一条没送出去，一条送到了").toEqual(["work-fine"]);
  scene.sends.reset();
  await scene.patrol(ROUNDS);
  expect(got(scene)).toEqual(["work-fine", "work-failed"]);
  await scene.patrol(ROUNDS);
  expect(got(scene), "成了以后不再推").toEqual(["work-fine", "work-failed"]);
});

/** 头一回没推成、后来才推成的两种情形；做完时 work-late 应当已经送到 1 次。 */
const PUSHED_LATER = [
  {
    why: "对接上线晚了、补推到的", liaisonOnline: false,
    push: async (scene: InboxScene) => {
      await reportAndPatrol(scene, MEMBER, 1, "work-late");
      await scene.liaisonComesOnline();
    },
  },
  {
    why: "没送出去、再试送到的", liaisonOnline: true,
    push: async (scene: InboxScene) => {
      scene.sends.refuse(LIAISON, "work-late");
      await reportAndPatrol(scene, MEMBER, 1, "work-late");
      scene.sends.reset();
    },
  },
];

it.each(PUSHED_LATER)("#1480 第1、6条：$why，之后后台再重启也不再推", async ({ liaisonOnline, push }) => {
  const scene = await openScene(liaisonOnline);
  await push(scene);
  await scene.patrol(ROUNDS);
  expect(got(scene), "重启前送到了 1 次").toEqual(["work-late"]);
  await scene.restart();
  await scene.patrol(ROUNDS);
  expect(got(scene), "重启后不再推").toEqual(["work-late"]);
});

/** 对接不在时积下三条，两个组员交错着报。 */
async function pileUp(scene: InboxScene): Promise<void> {
  await reportAndPatrol(scene, OTHER, 1, "work-1");
  await reportAndPatrol(scene, MEMBER, 1, "work-2");
  await reportAndPatrol(scene, OTHER, 2, "work-3");
}

describe("对接一直不上线，积了好几条", () => {
  const PILED = ["work-1", "work-2", "work-3"];

  it.each([
    { when: "后台没重启", restart: false },
    { when: "积着的时候后台重启过", restart: true },
  ])("#1480 第7条：上线后每条各 1 次，次序照原来的，刚上线又来的排在最后（$when）", async ({ restart }) => {
    const scene = await openScene(false);
    await pileUp(scene);
    if (restart) {
      await scene.restart();
      await scene.patrol(ROUNDS);
    }
    await scene.liaisonComesOnline();
    await reportAndPatrol(scene, MEMBER, 2, "work-4");
    expect(got(scene)).toEqual([...PILED, "work-4"]);
  });

  it("#1480 第7条：补推过以后，wait-all 照样每条拿到 1 次，次序照原来的", async () => {
    const scene = await openScene(false);
    await pileUp(scene);
    await scene.liaisonComesOnline();
    await scene.patrol(ROUNDS);
    for (let round = 0; round < 3; round += 1) await scene.waitAll();
    expect(tags(scene.heardByWaitAll())).toEqual(PILED);
  });

  it("#1480 第7条：wait-all 已经拿过的，对接上线以后 wait-all 不会再拿到一遍", async () => {
    const scene = await openScene(false);
    await pileUp(scene);
    await scene.waitAll();
    expect(tags(scene.heardByWaitAll()), "对接不在，wait-all 照样都拿到").toEqual(PILED);
    await scene.liaisonComesOnline();
    await scene.patrol(ROUNDS);
    for (let round = 0; round < 3; round += 1) await scene.waitAll();
    expect(tags(scene.heardByWaitAll())).toEqual(PILED);
  });
});

import { expect, it, vi } from "vitest";
import { BoardEventLog, listStatuses, markRead, waitForStatuses, withSeenEnv, type SeenEnv, type SeenTerminalSpec } from "./board-seen-label-test-fixture.ts";

// #385 读：后台从 herdr-core 拿到的 `herdr.seen` 标签和后台自己记的「看过到哪一轮」取较大的。
// 「后台记录 N」都用看板的 `agents.markRead` 在终端 turn 为 N 时记下，再换一份 herdr-core 快照重启后台。

const SEEN = "herdr.seen";

/** First backend: every terminal sits at its own `turn`, the owner marks each one read up to that turn. */
async function seedReadRecords(env: SeenEnv, records: readonly SeenTerminalSpec[]): Promise<Awaited<ReturnType<SeenEnv["boot"]>>> {
  const server = await env.boot();
  await waitForStatuses(server, Object.fromEntries(records.map((r) => [`m1:${r.address}`, "new_reply"])));
  for (const r of records) {
    expect(await markRead(server, `m1:${r.address}`, r.turn)).toMatchObject({ status: 200 });
  }
  await waitForStatuses(server, Object.fromEntries(records.map((r) => [`m1:${r.address}`, "idle"])));
  return server;
}

it("#385 标准 1：快照里 herdr.seen 与后台记录取较大；没有标签或值不是非负整数时只用后台记录", async () => {
  const seeds: SeenTerminalSpec[] = [
    { address: "t1", turn: 3 },
    { address: "t2", turn: 5 },
    { address: "t3", turn: 3 },
    { address: "t4", turn: 3 },
    { address: "t5", turn: 3 },
  ];
  await withSeenEnv(seeds, { withRemote: false }, async (env) => {
    const first = await seedReadRecords(env, seeds);
    const second = await env.restart(first, () => {
      env.core.replaceTerminals([
        { address: "t1", turn: 5, labels: { [SEEN]: "5" } },
        { address: "t2", turn: 5, labels: { [SEEN]: "2" } },
        { address: "t3", turn: 5 },
        { address: "t4", turn: 5, labels: { [SEEN]: "abc" } },
        { address: "t5", turn: 5, labels: { [SEEN]: "-1" } },
      ]);
    });
    const expected = {
      "m1:t1": "idle", // 后台记录 3、标签 5
      "m1:t2": "idle", // 后台记录 5、标签 2
      "m1:t3": "new_reply", // 后台记录 3、没有标签
      "m1:t4": "new_reply", // 后台记录 3、标签 abc
      "m1:t5": "new_reply", // 后台记录 3、标签 -1
    };
    await waitForStatuses(second, { "m1:t1": "idle" });
    const statuses = await listStatuses(second);
    expect(Object.fromEntries(Object.keys(expected).map((id) => [id, statuses.get(id)]))).toEqual(expected);
  });
});

it("#385 标准 2：读到的较大值记回后台，重启后 herdr-core 那边没了标签仍是 idle", async () => {
  await withSeenEnv([{ address: "t1", turn: 3 }], { withRemote: false }, async (env) => {
    const first = await seedReadRecords(env, [{ address: "t1", turn: 3 }]);
    const second = await env.restart(first, () => {
      env.core.replaceTerminals([{ address: "t1", turn: 5, labels: { [SEEN]: "5" } }]);
    });
    await waitForStatuses(second, { "m1:t1": "idle" });

    const third = await env.restart(second, () => {
      env.core.replaceTerminals([{ address: "t1", turn: 5 }]);
    });
    expect(env.core.labelsOf("t1")).not.toHaveProperty(SEEN);
    await waitForStatuses(third, { "m1:t1": "idle" });
  });
});

it("#385 标准 3：别处把 herdr.seen 写到当前 turn，看板 SSE 收到一次 idle 的 agent_upserted，值没变不重复推", async () => {
  const seeds: SeenTerminalSpec[] = [{ address: "t1", turn: 3 }, { address: "t2", turn: 5 }];
  await withSeenEnv(seeds, { withRemote: false }, async (env) => {
    const first = await seedReadRecords(env, [{ address: "t1", turn: 3 }]);
    const second = await env.restart(first, () => {
      env.core.replaceTerminals([{ address: "t1", turn: 5 }, { address: "t2", turn: 5 }]);
    });
    await waitForStatuses(second, { "m1:t1": "new_reply", "m1:t2": "new_reply" });

    const events = await BoardEventLog.open(second);
    try {
      env.core.setLabelsElsewhere("t1", { [SEEN]: "5" });
      await vi.waitFor(() => { expect(events.upserts("m1:t1", "idle")).toBe(1); }, { timeout: 2_000, interval: 20 });

      // 同样的值再来一次；之后 t2 的变化作界，看板按序收事件，t2 到了说明 t1 那次已处理完。
      env.core.setLabelsElsewhere("t1", { [SEEN]: "5" });
      env.core.setLabelsElsewhere("t2", { [SEEN]: "5" });
      await vi.waitFor(() => { expect(events.upserts("m1:t2", "idle")).toBe(1); }, { timeout: 2_000, interval: 20 });
      expect(events.upserts("m1:t1", "idle")).toBe(1);
    } finally {
      events.close();
    }
  });
});

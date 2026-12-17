import { expect, it } from "vitest";
import { markRead, waitForStatuses, withSeenEnv } from "../board-seen-label-test-fixture.ts";

// #671 验收测试：验证假 herdr-core 的 replaceTerminals 运行期守卫，
// 以及 markRead 返回后立即停机再替换快照重启时，旧后台的异步写入不会覆写新快照。

const SEEN = "herdr.seen";
const GUARD_ERROR = /stop|running|active|connect|restart|停/i;

it("#671 标准 1：后台运行或连接未断开时调用 replaceTerminals 必须抛错拒绝且不破坏现有终端状态", async () => {
  await withSeenEnv([{ address: "t1", turn: 3 }], { withRemote: false }, async (env) => {
    const first = await env.boot();
    await waitForStatuses(first, { "m1:t1": "new_reply" });

    expect(() => {
      env.core.replaceTerminals([{ address: "t1", turn: 5, labels: { [SEEN]: "5" } }]);
    }).toThrow(GUARD_ERROR);
    expect(env.core.labelsOf("t1")).toEqual({});

    expect(await markRead(first, "m1:t1", 3)).toMatchObject({ status: 200 });

    expect(() => {
      env.core.replaceTerminals([{ address: "t1", turn: 5, labels: { [SEEN]: "5" } }]);
    }).toThrow(GUARD_ERROR);
    expect(env.core.labelsOf("t1")[SEEN]).not.toBe("5");
  });
});

it("#671 标准 2：markRead 返回后立即 stop，停机后替换快照并重启，新快照 herdr.seen 不被旧后台滞后写入覆写且连续重启无标签仍为 idle", async () => {
  await withSeenEnv([{ address: "t1", turn: 3 }], { withRemote: false }, async (env) => {
    const first = await env.boot();
    await waitForStatuses(first, { "m1:t1": "new_reply" });
    expect(await markRead(first, "m1:t1", 3)).toMatchObject({ status: 200 });

    await first.stop();
    env.core.replaceTerminals([{ address: "t1", turn: 5, labels: { [SEEN]: "5" } }]);

    const second = await env.boot();
    expect(env.core.labelsOf("t1")[SEEN]).toBe("5");
    await waitForStatuses(second, { "m1:t1": "idle" });

    await second.stop();
    env.core.replaceTerminals([{ address: "t1", turn: 5 }]);

    const third = await env.boot();
    expect(env.core.labelsOf("t1")).not.toHaveProperty(SEEN);
    await waitForStatuses(third, { "m1:t1": "idle" });
  });
});

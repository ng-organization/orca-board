import { expect, it } from "vitest";
import {
  ADDRESS_OF, AI, OTHER_AI, PIN_LABEL, REMOTE_AI, SHELL,
  lastPushed, openEvents, pin, pinOf, pinnedMsIn, waitListed, waitListedPin, waitPushedPin, withPinEnv,
} from "./terminal-pin-test-fixture.ts";

// #563 验收第 3、4 条：看板拿到的数据。`GET /api/agents` 和 `/api/events` 推送里，AI 和普通终端都带可选字段
// pinnedAt（ISO 时间，从终端标签 orca.pinned 换算），没置顶的不带；标签在别处被改了跟着变；后台重启后从标签读回来。
// 终端怎么摆见 terminal-pin-test-fixture.ts 开头。

const PINNED_ELSEWHERE_MS = Date.parse("2026-12-01T08:30:15.123Z");

function withoutPin(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).filter(([key]) => key !== PIN_LABEL));
}

it("#563-3 GET /api/agents：置顶的 AI 和普通终端带 pinnedAt（跟接口返回的同一时间），没置顶的不带；取消后又不带了", async () => {
  await withPinEnv({}, async ({ boot }) => {
    const server = await boot();
    const before = await waitListed(server, [AI, SHELL, OTHER_AI, REMOTE_AI]);
    for (const id of [AI, SHELL, OTHER_AI, REMOTE_AI]) expect(pinOf(before.get(id)), `置顶前 ${id} 不带 pinnedAt`).toBe("absent");

    const aiMs = pinnedMsIn(await pin(server, AI, true), AI);
    const shellMs = pinnedMsIn(await pin(server, SHELL, true), SHELL);
    await waitListedPin(server, AI, aiMs);
    await waitListedPin(server, SHELL, shellMs);
    const after = await waitListed(server, [OTHER_AI, REMOTE_AI]);
    expect(pinOf(after.get(OTHER_AI)), "没钉的 m1:t3 不带 pinnedAt").toBe("absent");
    expect(pinOf(after.get(REMOTE_AI)), "没钉的 m2:t1 不带 pinnedAt").toBe("absent");

    pinnedMsIn(await pin(server, AI, false), AI);
    pinnedMsIn(await pin(server, SHELL, false), SHELL);
    await waitListedPin(server, AI, null);
    await waitListedPin(server, SHELL, null);
  });
});

it("#563-3 /events 推送：开着的推送里，置顶后 AI 和普通终端的更新带 pinnedAt，取消后的更新不带；一开始的快照里没置顶的不带", async () => {
  await withPinEnv({}, async ({ boot }) => {
    const server = await boot();
    await waitListed(server, [AI, SHELL, OTHER_AI]);
    const log = await openEvents(server);
    try {
      for (const id of [AI, SHELL, OTHER_AI]) expect(pinOf(lastPushed(log, id)), `快照里 ${id} 不带 pinnedAt`).toBe("absent");

      const aiMs = pinnedMsIn(await pin(server, AI, true), AI);
      const shellMs = pinnedMsIn(await pin(server, SHELL, true), SHELL);
      await waitPushedPin(log, AI, aiMs);
      await waitPushedPin(log, SHELL, shellMs);

      pinnedMsIn(await pin(server, AI, false), AI);
      pinnedMsIn(await pin(server, SHELL, false), SHELL);
      await waitPushedPin(log, AI, null);
      await waitPushedPin(log, SHELL, null);
    } finally {
      log.close();
    }
  });
});

it("#563-3 标签在别处被改了（别的浏览器、命令行直接改 herdr-core 的标签）：/api/agents 和 /events 推送都跟着变，AI 和普通终端一样", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [AI, SHELL]);
    const log = await openEvents(server);
    try {
      for (const id of [AI, SHELL]) {
        const address = ADDRESS_OF[id] ?? "";
        core.setLabelsElsewhere(address, { ...core.labelsOf(address), [PIN_LABEL]: String(PINNED_ELSEWHERE_MS) });
        await waitListedPin(server, id, PINNED_ELSEWHERE_MS);
        await waitPushedPin(log, id, PINNED_ELSEWHERE_MS);

        core.setLabelsElsewhere(address, withoutPin(core.labelsOf(address)));
        await waitListedPin(server, id, null);
        await waitPushedPin(log, id, null);
      }

      // 在看板上置顶后，又在别处取消：看板跟着变成没置顶。
      const pinnedAgainMs = pinnedMsIn(await pin(server, AI, true), AI);
      expect(pinnedAgainMs, "看板再次置顶 m1:t1 返回时间戳").toEqual(expect.any(Number));
      await waitListedPin(server, AI, pinnedAgainMs);
      await waitPushedPin(log, AI, pinnedAgainMs);
      core.setLabelsElsewhere("t1", withoutPin(core.labelsOf("t1")));
      await waitListedPin(server, AI, null);
      await waitPushedPin(log, AI, null);
    } finally {
      log.close();
    }
  });
});

it("#563-4 后台重启（同一个数据目录）：从终端标签读回来，AI 和普通终端的 pinnedAt 跟重启前一样，没钉的仍不带", async () => {
  await withPinEnv({}, async ({ boot, stop }) => {
    const first = await boot();
    await waitListed(first, [AI, SHELL]);
    const aiMs = pinnedMsIn(await pin(first, AI, true), AI);
    const shellMs = pinnedMsIn(await pin(first, SHELL, true), SHELL);
    await waitListedPin(first, AI, aiMs);
    await waitListedPin(first, SHELL, shellMs);
    await stop(first);

    const again = await boot();
    await waitListedPin(again, AI, aiMs);
    await waitListedPin(again, SHELL, shellMs);
    const listing = await waitListed(again, [OTHER_AI]);
    expect(pinOf(listing.get(OTHER_AI)), "没钉的 m1:t3 重启后仍不带 pinnedAt").toBe("absent");
  });
});

it("#563-4 后台重启（全新的数据目录，只能从终端标签来）：AI 和普通终端的 pinnedAt 跟重启前一样", async () => {
  await withPinEnv({}, async ({ boot, stop }) => {
    const first = await boot();
    await waitListed(first, [AI, SHELL]);
    const aiMs = pinnedMsIn(await pin(first, AI, true), AI);
    const shellMs = pinnedMsIn(await pin(first, SHELL, true), SHELL);
    await waitListedPin(first, AI, aiMs);
    await waitListedPin(first, SHELL, shellMs);
    await stop(first);

    const fresh = await boot("orca-home-fresh");
    await waitListedPin(fresh, AI, aiMs);
    await waitListedPin(fresh, SHELL, shellMs);
    const listing = await waitListed(fresh, [OTHER_AI]);
    expect(pinOf(listing.get(OTHER_AI)), "没钉的 m1:t3 重启后仍不带 pinnedAt").toBe("absent");
  });
});

it("#563-4 后台起来之前终端上就带着 orca.pinned（之前置顶的）：起来后读到，pinnedAt 就是标签里的时间；空值当没置顶", async () => {
  const labels = {
    t3: { [PIN_LABEL]: String(PINNED_ELSEWHERE_MS) },
    t2: { [PIN_LABEL]: String(PINNED_ELSEWHERE_MS + 1) },
    "box2/t1": { [PIN_LABEL]: "" },
  };
  await withPinEnv({ labels }, async ({ boot }) => {
    const server = await boot();
    await waitListedPin(server, OTHER_AI, PINNED_ELSEWHERE_MS);
    await waitListedPin(server, SHELL, PINNED_ELSEWHERE_MS + 1);
    const listing = await waitListed(server, [AI, REMOTE_AI]);
    expect(pinOf(listing.get(AI)), "没带标签的 m1:t1 不带 pinnedAt").toBe("absent");
    expect(pinOf(listing.get(REMOTE_AI)), "orca.pinned 为空的 m2:t1 不带 pinnedAt").toBe("absent");
  });
});

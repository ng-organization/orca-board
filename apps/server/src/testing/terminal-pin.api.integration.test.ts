import { expect, it, vi } from "vitest";
import {
  ADDRESS_OF, AI, OTHER_AI, PIN_LABEL, REMOTE_AI, REMOTE_MACHINE, SHELL,
  errorCode, labelMs, nonOwnerTokens, pin, pinOf, pinnedMsIn, waitClockPast, waitListed, withPinEnv,
} from "./terminal-pin-test-fixture.ts";

// #563 验收第 1、2、5 条：置顶接口 POST /terminals/{terminalId}/pin 本身。只从外面看：接口的返回和错误、
// 假 herdr-core 上终端的标签。终端怎么摆见 terminal-pin-test-fixture.ts 开头：m1:t1 是 AI、m1:t2 是普通终端、
// m2:t1 是远端电脑 box2 上的 AI。

const WAIT = { timeout: 3_000, interval: 25 } as const;

it("#563-1 owner 调 POST /terminals/{terminalId}/pin：AI 和普通终端都能置顶、取消，返回正好是 { terminalId, pinnedAt }（置顶是 ISO 时间，取消是 null）", async () => {
  await withPinEnv({}, async ({ boot }) => {
    const server = await boot();
    await waitListed(server, [AI, SHELL]);
    for (const id of [AI, SHELL]) {
      const pinnedMs = pinnedMsIn(await pin(server, id, true), id);
      expect(pinnedMs, `${id} 置顶后返回的 pinnedAt 是时间`).toEqual(expect.any(Number));
      expect(pinnedMsIn(await pin(server, id, false), id), `${id} 取消后返回的 pinnedAt 是 null`).toBeNull();
    }
  });
});

it("#563-1 #563-5 只有 owner 能调：AI 角色凭证、单干 AI 凭证都被拒（403），终端上没写 orca.pinned", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [AI, SHELL]);
    for (const { who, token } of nonOwnerTokens(server)) {
      for (const id of [AI, SHELL]) {
        const reply = await pin(server, id, true, token);
        expect(reply.status, `${who}钉 ${id}：${JSON.stringify(reply)}`).toBe(403);
      }
    }
    expect(core.labelCalls.filter((call) => PIN_LABEL in call.labels), "被拒的调用没有让 herdr-core 写 orca.pinned").toEqual([]);
    expect(labelMs(core, ADDRESS_OF[AI] ?? ""), "m1:t1 没有 orca.pinned").toBeNull();
    expect(labelMs(core, ADDRESS_OF[SHELL] ?? ""), "m1:t2 没有 orca.pinned").toBeNull();
  });
});

it("#563-2 置顶后终端标签里有 orca.pinned（置顶那一刻的毫秒时间戳，返回的 pinnedAt 就是它）；取消后没有了或为空（AI 和普通终端一样）", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [AI, SHELL]);
    for (const id of [AI, SHELL]) {
      const address = ADDRESS_OF[id] ?? "";
      const before = Date.now();
      const pinnedMs = pinnedMsIn(await pin(server, id, true), id);
      const after = Date.now();
      await vi.waitFor(() => { expect(labelMs(core, address), `${address} 有 orca.pinned`).not.toBeNull(); }, WAIT);
      const written = labelMs(core, address) ?? Number.NaN;
      expect(written, `${address} 的 orca.pinned 是调接口那一刻的毫秒时间戳`).toBeGreaterThanOrEqual(before);
      expect(written).toBeLessThanOrEqual(after);
      expect(pinnedMs, "返回的 pinnedAt 跟标签是同一毫秒").toBe(written);

      pinnedMsIn(await pin(server, id, false), id);
      await vi.waitFor(() => { expect(labelMs(core, address), `取消后 ${address} 的 orca.pinned 没有了或为空`).toBeNull(); }, WAIT);
    }
    expect(labelMs(core, ADDRESS_OF[OTHER_AI] ?? ""), "没钉的 m1:t3 不带 orca.pinned").toBeNull();
  });
});

it("#563-2 已置顶的再置顶一次，不改原来的时间（标签和返回的 pinnedAt 都还是第一次的）", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [AI, SHELL]);
    for (const id of [AI, SHELL]) {
      const address = ADDRESS_OF[id] ?? "";
      const first = pinnedMsIn(await pin(server, id, true), id);
      await vi.waitFor(() => { expect(labelMs(core, address)).toBe(first); }, WAIT);
      await waitClockPast(first ?? Date.now());
      const again = pinnedMsIn(await pin(server, id, true), id);
      expect(again, `${id} 再钉一次，返回的还是第一次的时间`).toBe(first);
      await waitClockPast(Date.now());
      expect(labelMs(core, address), `${address} 的 orca.pinned 还是第一次的时间`).toBe(first);
    }
  });
});

it("#563-2 钉远端电脑上的 AI：orca.pinned 写在 herdr-core 里那台电脑的终端 box2/t1 上，不写本机同号的 t1", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [REMOTE_AI]);
    const pinnedMs = pinnedMsIn(await pin(server, REMOTE_AI, true), REMOTE_AI);
    await vi.waitFor(() => { expect(labelMs(core, `${REMOTE_MACHINE}/t1`)).toBe(pinnedMs); }, WAIT);
    expect(labelMs(core, "t1"), "本机 t1 没被写").toBeNull();
  });
});

it("#563-5 不认识的终端返回 TERMINAL_NOT_FOUND，不写任何标签", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [AI, REMOTE_AI]);
    for (const id of ["m1:t99", "m2:t99"]) {
      const reply = await pin(server, id, true);
      expect(reply.status, `${id}：${JSON.stringify(reply)}`).not.toBe(200);
      expect(errorCode(reply), `${id} 的错误码`).toBe("TERMINAL_NOT_FOUND");
    }
    for (const address of Object.values(ADDRESS_OF)) expect(labelMs(core, address), `${address} 没被写`).toBeNull();
  });
});

it("#563-5 远端电脑连不上（herdr-core 报那台电脑 unreachable）：返回 MACHINE_UNREACHABLE，不写标签，看板上也不算置顶", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    core.setMachineState(REMOTE_MACHINE, "unreachable");
    const server = await boot();
    await waitListed(server, [REMOTE_AI]);
    const reply = await pin(server, REMOTE_AI, true);
    expect(reply.status, JSON.stringify(reply)).not.toBe(200);
    expect(errorCode(reply)).toBe("MACHINE_UNREACHABLE");
    expect(core.labelsOf(`${REMOTE_MACHINE}/t1`), "box2/t1 没有 orca.pinned").not.toHaveProperty([PIN_LABEL]);
    expect(pinOf((await waitListed(server, [REMOTE_AI])).get(REMOTE_AI)), "/api/agents 里 m2:t1 不带 pinnedAt").toBe("absent");
  });
});

it("#563-5 远端电脑写标签时连不上（herdr-core 回 unavailable）：返回 MACHINE_UNREACHABLE，不写标签，看板上也不算置顶", async () => {
  await withPinEnv({}, async ({ core, boot }) => {
    const server = await boot();
    await waitListed(server, [REMOTE_AI]);
    core.failLabels(`${REMOTE_MACHINE}/t1`, -32000, "unavailable");
    const reply = await pin(server, REMOTE_AI, true);
    expect(reply.status, JSON.stringify(reply)).not.toBe(200);
    expect(errorCode(reply)).toBe("MACHINE_UNREACHABLE");
    expect(core.labelsOf(`${REMOTE_MACHINE}/t1`), "box2/t1 没有 orca.pinned").not.toHaveProperty([PIN_LABEL]);
    expect(pinOf((await waitListed(server, [REMOTE_AI])).get(REMOTE_AI)), "/api/agents 里 m2:t1 不带 pinnedAt").toBe("absent");
  });
});

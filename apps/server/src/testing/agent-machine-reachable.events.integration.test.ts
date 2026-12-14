import { expect, it, vi } from "vitest";
import { withOtherGroupEnv } from "./project-other-group-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";
import {
  IDS, REMOTE_MACHINE, SETTLE, describeFrames, describeMembers, disconnectRemote, foldStream, isShownReachable,
  readFreshStream, reconnectRemote, remoteLayout, waitForAllReachable,
} from "./agent-machine-reachable-test-fixture.ts";

// #415 验收第 3 条：后台 + 假的 herdr-core（#434 的那个），以交办人身份读看板事件流 `/api/events`，把收到的快照和
// agent_upserted / terminal_upserted / *_removed 按看板的做法依次套上，看每个 AI、普通终端最后是什么样。
// 摆的终端和「断开」「重新连上」的做法同 agent-machine-reachable.api.integration.test.ts：box2（m2）上一个活着的 AI、
// 一个崩掉的 AI、一个普通终端，本机 m1 一个 AI。「不带 false」= 字段省略或为 true。

it("#415 验收 3 /events：开着的事件流里，box2 断开后推来的 AI 更新带 machineReachable: false，跟 box2 上的普通终端一致；box2 重新连上后推来的更新去掉 false", async () => {
  await withOtherGroupEnv({ machines: { [REMOTE_MACHINE]: "connected" }, layout: remoteLayout }, async ({ boot, core }) => {
    const server = await boot();
    await waitForAllReachable(server);
    const stream = await BoardStream.open(server, null);
    try {
      await vi.waitFor(() => {
        const members = foldStream(stream);
        expect(Object.values(IDS).map((id) => isShownReachable(members.get(id))), `事件流开头：${describeMembers(members)}`)
          .toEqual([true, true, true, true]);
      }, SETTLE);

      await disconnectRemote(core);
      await vi.waitFor(() => {
        const members = foldStream(stream);
        const where = `${describeMembers(members)} | ${describeFrames(stream)}`;
        expect({
          ai: members.get(IDS.remoteAi)?.machineReachable,
          crashedAi: members.get(IDS.remoteCrashedAi)?.machineReachable,
          shell: members.get(IDS.remoteShell)?.machineReachable,
        }, `box2 断开后推来的更新：AI 跟普通终端一样带 false：${where}`).toEqual({ ai: false, crashedAi: false, shell: false });
        expect(isShownReachable(members.get(IDS.localAi)), `本机 m1 的 AI 不带 false：${where}`).toBe(true);
      }, SETTLE);

      await reconnectRemote(core);
      await vi.waitFor(() => {
        const members = foldStream(stream);
        const where = `${describeMembers(members)} | ${describeFrames(stream)}`;
        expect({
          ai: isShownReachable(members.get(IDS.remoteAi)),
          crashedAi: isShownReachable(members.get(IDS.remoteCrashedAi)),
          shell: isShownReachable(members.get(IDS.remoteShell)),
        }, `box2 重新连上后推来的更新去掉了 false：${where}`).toEqual({ ai: true, crashedAi: true, shell: true });
      }, SETTLE);
    } finally {
      stream.close();
    }
  });
});

it("#415 验收 3 /events：box2 断开期间新打开的事件流，推来的内容里 box2 上的 AI 跟普通终端一样带 machineReachable: false", async () => {
  await withOtherGroupEnv({ machines: { [REMOTE_MACHINE]: "connected" }, layout: remoteLayout }, async ({ boot, core }) => {
    const server = await boot();
    await waitForAllReachable(server);
    await disconnectRemote(core);
    await vi.waitFor(async () => {
      const fresh = await readFreshStream(server);
      expect({
        ai: fresh.members.get(IDS.remoteAi)?.machineReachable,
        crashedAi: fresh.members.get(IDS.remoteCrashedAi)?.machineReachable,
        shell: fresh.members.get(IDS.remoteShell)?.machineReachable,
      }, `断开期间新打开的事件流：${describeMembers(fresh.members)} | ${fresh.frames}`).toEqual({ ai: false, crashedAi: false, shell: false });
    }, SETTLE);
  });
});

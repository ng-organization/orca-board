import { expect, it, vi } from "vitest";
import { withOtherGroupEnv } from "./project-other-group-test-fixture.ts";
import {
  IDS, REMOTE_MACHINE, SETTLE, describeMembers, isShownReachable, readAgentsAnswer, readMembers, remoteLayout,
  disconnectRemote, reconnectRemote, waitForAllReachable,
} from "./agent-machine-reachable-test-fixture.ts";

// #415 验收第 1、2 条和第 5 条「先有一个会失败的测试复现 500」：后台 + 假的 herdr-core（#434 的那个），只看 `GET /api/agents`
// 的返回。摆的终端：本机 m1 一个 AI；远端电脑 box2（m2）上一个正在干活的 AI、一个一分钟前崩掉的 AI（看板上留着显示出错）、
// 一个普通终端，都在同一个仓库里。「断开」= 让假 herdr-core 报 box2 连不上，等后台又查过两次机器状态，再让 herdr-core 断线重连（后台重新订阅、拿到全量终端），
// 跟 #434 的测试断开机器的做法一样，#415 的 500 就是这样看到的。「重新连上」= 假 herdr-core 报 box2 连着，等后台又查过两次。
// 「不带 false」= 字段省略或为 true。

it("#415 验收 1、5 复现 500：box2 上同时有 AI 和普通终端，box2 断开后 GET /api/agents 返回 200；box2 上的 AI（活着的、崩掉的）和普通终端都带 machineReachable: false，AI 保留断开前的状态", async () => {
  await withOtherGroupEnv({ machines: { [REMOTE_MACHINE]: "connected" }, layout: remoteLayout }, async ({ boot, core }) => {
    const server = await boot();
    const before = await waitForAllReachable(server);
    const statusBefore = { live: before.get(IDS.remoteAi)?.status, crashed: before.get(IDS.remoteCrashedAi)?.status };
    expect(statusBefore, `断开前的状态：${describeMembers(before)}`).toEqual({ live: "working", crashed: "error" });

    await disconnectRemote(core);
    await vi.waitFor(async () => {
      const answer = await readAgentsAnswer(server);
      expect(answer.status, `box2 断开后 /api/agents 应答 HTTP ${String(answer.status)}：${answer.text.slice(0, 300)}`).toBe(200);
      const where = describeMembers(answer.members);
      expect({
        ai: answer.members.get(IDS.remoteAi)?.machineReachable,
        crashedAi: answer.members.get(IDS.remoteCrashedAi)?.machineReachable,
        shell: answer.members.get(IDS.remoteShell)?.machineReachable,
      }, `box2 上的 AI 和普通终端都带 machineReachable: false：${where}`).toEqual({ ai: false, crashedAi: false, shell: false });
      expect({
        live: answer.members.get(IDS.remoteAi)?.status,
        crashed: answer.members.get(IDS.remoteCrashedAi)?.status,
      }, `AI 保留断开前最后知道的状态：${where}`).toEqual(statusBefore);
    }, SETTLE);
  });
});

it("#415 验收 2 连得上时不带 false：box2 连着时 box2 上的 AI 不带 machineReachable: false；本机 m1 的 AI 在 box2 连着、断开、重新连上时都不带 false；box2 重新连上后它的 AI 又不带 false", async () => {
  await withOtherGroupEnv({ machines: { [REMOTE_MACHINE]: "connected" }, layout: remoteLayout }, async ({ boot, core }) => {
    const server = await boot();
    const connected = await waitForAllReachable(server);
    expect({ local: isShownReachable(connected.get(IDS.localAi)), remote: isShownReachable(connected.get(IDS.remoteAi)) },
      `box2 连着时：${describeMembers(connected)}`).toEqual({ local: true, remote: true });

    await disconnectRemote(core);
    await vi.waitFor(async () => {
      const members = await readMembers(server);
      const where = describeMembers(members);
      expect(members.get(IDS.remoteShell)?.machineReachable, `后台已把 box2 当成连不上（普通终端带 false）：${where}`).toBe(false);
      expect(isShownReachable(members.get(IDS.localAi)), `box2 断开时本机 m1 的 AI 不带 false：${where}`).toBe(true);
    }, SETTLE);

    await reconnectRemote(core);
    await vi.waitFor(async () => {
      const members = await readMembers(server);
      const where = describeMembers(members);
      expect({
        local: isShownReachable(members.get(IDS.localAi)),
        ai: isShownReachable(members.get(IDS.remoteAi)),
        crashedAi: isShownReachable(members.get(IDS.remoteCrashedAi)),
      }, `box2 重新连上后：${where}`).toEqual({ local: true, ai: true, crashedAi: true });
    }, SETTLE);
  });
});

// 等组内的动静：经 herdr-core 的 terminal.wait 等子终端，调用方断开就立刻返回。
import { afterEach, expect, it, vi } from "vitest";
import {
  OWNER, closeMemoryWorkGroups, joinGroup, memoryCore, output, startGroup, startMemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";

afterEach(closeMemoryWorkGroups);

it("wait 调一次 herdr-core 的 terminal.wait，等负责人的任一子终端", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const groupId = await startGroup(wg);
  await joinGroup(core, "m2:t5", groupId);
  const waited = output(await wg.service.waitWorkGroup(OWNER, { groupId, timeoutSeconds: 5 }));
  expect(waited).toMatchObject({ groupId, ended: true, reason: "finished", unreadCount: 0 });
  expect(core.waits).toEqual([{ terminal: "t1", children: "any", timeout: 5 }]);
});

it("terminal.wait 还没结束时调用方断开：立刻返回 reason=aborted", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const groupId = await startGroup(wg);
  vi.spyOn(core.client, "waitTerminal").mockImplementation(() => new Promise(() => undefined));
  const controller = new AbortController();
  const waiting = wg.service.waitWorkGroup(OWNER, { groupId, timeoutSeconds: 30 }, controller.signal);
  controller.abort();
  expect(await waiting).toMatchObject({ ok: true, output: { reason: "aborted", ended: false } });
});

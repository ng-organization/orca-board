// 等组内的动静：经 herdr-core 的 terminal.wait 等子终端；期间来了新汇报、或调用方断开，都立刻返回。
import type { ReportPayload } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  OWNER, closeMemoryWorkGroups, doneReport, joinGroup, memoryCore, output, sendReport, startGroup, startMemoryWorkGroups,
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

it("等着时来了新汇报就返回 reason=report_received：标签补账、正式汇报顶替占位、普通新汇报各通知一次，重复的不通知", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const groupId = await startGroup(wg);
  await joinGroup(core, "m2:t5", groupId);
  const hcWait = vi.spyOn(core.client, "waitTerminal").mockImplementation(() => new Promise(() => undefined));
  const decide: ReportPayload = { kind: "decide", question: "Which cache?", options: ["redis", "memory"], recommendation: "memory", reason: "simpler" };
  const label = (seq: string) => wg.service.handleHerdrFactEvent({
    seq: 1_000, type: "labels", terminal: "box2/t5", machine: "box2",
    data: { labels: { group: groupId, "orca.role": "worker", "orca.report": "decide", "orca.report.seq": seq, "orca.report.ref": "pr#2" } },
  });
  /** 先等上，再送一次；送完就断开，所以没被通知到的会返回 aborted，不会一直挂着。 */
  const reasonAfter = async (deliver: () => Promise<unknown>): Promise<string> => {
    const calls = hcWait.mock.calls.length;
    const controller = new AbortController();
    const waiting = wg.service.waitWorkGroup(OWNER, { groupId, timeoutSeconds: 30 }, controller.signal);
    await vi.waitFor(() => { expect(hcWait).toHaveBeenCalledTimes(calls + 1); });
    await deliver();
    controller.abort();
    return output(await waiting).reason;
  };

  expect.soft(await reasonAfter(() => label("2")), "标签补账").toBe("report_received");
  expect.soft(await reasonAfter(() => sendReport(wg, groupId, "m2:t5", 2, decide)), "正式汇报顶替占位").toBe("report_received");
  expect.soft(await reasonAfter(() => sendReport(wg, groupId, "m2:t5", 2, decide)), "正式汇报重复").toBe("aborted");
  expect.soft(await reasonAfter(() => label("2")), "标签重复").toBe("aborted");
  expect.soft(await reasonAfter(() => sendReport(wg, groupId, "m2:t5", 3, doneReport("3"))), "普通新汇报").toBe("report_received");
});

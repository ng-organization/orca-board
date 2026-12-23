// 照标签叫醒负责人这一段：同一次上报只留一份、失败有上限、跟判拒收撞上时让着拒收。
import { workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  GROUP_ID, LEAD, WAKE_DELAY_MS, cutAfterAdvance, formal, inbox, queuedGroup, roster, seeLabel, target, wakes, type Rig,
} from "./work-group-report-test-fixture.ts";
import { claimLabelWake, isAwaitingFormalReport, waitForReportWake } from "./work-group-report-wake.ts";

afterEach(() => { vi.useRealTimers(); });

/** 给负责人发话一直失败；贴标签照真的那样又引来一次标签事件。 */
function unreachableLead(rig: Rig, seq: number): { readonly rig: Rig; readonly sends: () => number; readonly echoed: readonly Promise<void>[] } {
  let sends = 0;
  const echoed: Promise<void>[] = [];
  const failing: Rig = {
    ...rig,
    client: {
      ...rig.client,
      setTerminalLabels: async (params) => {
        if (rig.client.setTerminalLabels === undefined) throw new Error("no setTerminalLabels");
        const terminal = await rig.client.setTerminalLabels(params);
        echoed.push(seeLabel(failing, seq));
        return terminal;
      },
    },
    dispatch: { ...rig.dispatch, sendToTerminal: () => { sends += 1; return Promise.reject(new Error("send boom")); } },
  };
  return { rig: failing, sends: () => sends, echoed };
}

it("等着的时候再看到同一个标签：并进已有的那份，不多等一份；换一个序号的另算", async () => {
  const rig = await queuedGroup();
  const sightings = [1, 2, 3, 4].map(() => seeLabel(rig, 1));
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  sightings.push(seeLabel(rig, 2));
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(2);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await Promise.all(sightings);
  expect(wakes(rig)).toHaveLength(2);
});

it("单已换、叫醒一直失败，贴新单号又引来标签事件：叫几次就停，不转圈也不越等越多；正式的重发照样办完", async () => {
  const base = await queuedGroup();
  const { rig, sends, echoed } = unreachableLead(base, 1);
  await expect(formal(rig, 1, 101)).rejects.toThrow("send boom");
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS * 100);
  expect(sends(), "请求叫一次、照标签叫一次；叫的时候引来的标签事件并掉，不再转").toBe(2);
  expect(vi.getTimerCount()).toBe(0);

  // 标签事件也可能在叫醒失败以后才到，或者重连又看到：再试，但次数有上限。
  for (let round = 0; round < 6; round += 1) {
    const seen = seeLabel(rig, 1);
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
    await seen;
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(sends(), "照标签最多叫三次").toBe(4);
  expect(rig.warnings).toHaveLength(3);
  await Promise.all(echoed);

  expect(await formal(base, 1, 101)).toMatchObject({ ok: true, deduplicated: false, queueAdvanced: { nextIssue: 102 } });
  expect(roster(rig)).toMatchObject({ issueQueue: [102], completedIssues: [101] });
  expect(wakes(rig)).toHaveLength(1);
});

it("正在判拒收时等待到点：叫醒排在撤占位后面，不叫醒", async () => {
  const rig = await queuedGroup();
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(0);
  expect(inbox(rig)).toHaveLength(1);

  const reading = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const getDoc = vi.spyOn(rig.client, "getDoc").mockImplementationOnce(async (params) => {
    expect(params.name).toBe(workGroupRosterDocName(GROUP_ID));
    reading.resolve(undefined);
    await release.promise;
    return rig.core.readDoc(params.name);
  });
  const refused = formal(rig, 1, 999);
  await reading.promise;
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  release.resolve(undefined);

  expect(await refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  await seen;
  expect(getDoc).toHaveBeenCalled();
  expect(inbox(rig)).toEqual([]);
  expect(wakes(rig)).toEqual([]);
});

it.each([{ when: "已经照标签叫醒过", woken: true }, { when: "还没叫醒", woken: false }])("断在换单之后，用下一个序号重报 #101（$when）：拒收并写明 #102、撤掉占位，接着 #102 能报完", async ({ woken }) => {
  const rig = await queuedGroup();
  await cutAfterAdvance(rig);
  const first = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(woken ? WAKE_DELAY_MS : 0);
  await rig.core.setLabels(LEAD, { "orca.report": "done", "orca.report.seq": "2" });
  const second = seeLabel(rig, 2);
  await vi.advanceTimersByTimeAsync(0);
  expect(inbox(rig).map((entry) => entry.seq)).toEqual([1, 2]);

  const refused = await formal(rig, 2, 101);
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect(JSON.stringify(refused)).toContain("#102");
  expect(inbox(rig).map((entry) => entry.seq), "被拒的 2 号撤掉，已换单的 1 号留着").toEqual([1]);

  expect(await formal(rig, 3, 102)).toMatchObject({ ok: true, queueAdvanced: { completedIssue: 102, nextIssue: null } });
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await Promise.all([first, second]);
  expect(roster(rig)).toMatchObject({ issueQueue: [], completedIssues: [101, 102] });
  expect(inbox(rig).map((entry) => entry.seq)).toEqual([1, 3]);
});

it("标签到点叫醒失败：记一条告警、不往外抛，也不算叫过，再看到标签会重新叫", async () => {
  const rig = await queuedGroup();
  const failing: Rig = { ...rig, dispatch: { ...rig.dispatch, sendToTerminal: () => Promise.reject(new Error("send boom")) } };
  const seen = seeLabel(failing, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  expect(rig.warnings).toEqual(["work_group_report_label_wake_failed"]);

  const again = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await again;
  expect(wakes(rig)).toHaveLength(1);
});

it("还在等正式那句，只算等的那一段：到点开始叫、叫失败、后台关了，都不算在等", async () => {
  const rig = await queuedGroup();
  const awaiting = (seq: number): boolean => isAwaitingFormalReport(rig.client, GROUP_ID, { from: LEAD, seq });
  expect(awaiting(1), "没有记录").toBe(false);

  const claim = claimLabelWake(target(rig, 1));
  if (claim === null) throw new Error("expected a claim");
  const due = waitForReportWake(claim, WAKE_DELAY_MS);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS - 1);
  expect([awaiting(1), awaiting(2)]).toEqual([true, false]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await due).toBe(true);
  expect(awaiting(1), "正在叫").toBe(false);
  expect(claimLabelWake(target(rig, 1)), "正在叫的时候仍只留一份").toBeNull();
  claim.release(true);
  expect(awaiting(1), "叫失败").toBe(false);

  const closing = new AbortController();
  const seen = seeLabel(rig, 2, closing.signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(awaiting(2)).toBe(true);
  closing.abort();
  await seen;
  expect(awaiting(2), "后台关了").toBe(false);
});

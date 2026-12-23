// 巡检报不报占位，跟着照标签叫醒那份记录走：还在等正式那句就先压着，等到点就报，不管叫醒办得怎样。
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { QuotaService } from "./quota-service.ts";
import { GROUP_ID, LEAD, WAKE_DELAY_MS, formal, inbox, queuedGroup, seeLabel, type Rig } from "./work-group-report-test-fixture.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";

const LIAISON = "m1:t9";

afterEach(() => { vi.useRealTimers(); });

interface Watched {
  /** 给负责人发话走 `sendToLead`，其余照常。 */
  readonly rig: Rig;
  /** 再扫一轮，返回对接到现在为止收到的推送。 */
  readonly scan: () => Promise<readonly string[]>;
}

interface WatchOptions {
  readonly sendToLead?: HerdrDispatchPort["sendToTerminal"];
  /** 给了它，负责人就算已经停下，巡检每轮都要查额度。 */
  readonly listQuota?: QuotaService["listQuota"];
}

async function leadStoppedGroup(): Promise<Rig> {
  const rig = await queuedGroup();
  const listTerminals: HerdrClientPort["listTerminals"] = async (all) => {
    const listed = await rig.client.listTerminals(all);
    return { ...listed, terminals: listed.terminals.map((t) => (t.address === LEAD.replace("m1:", "") ? { ...t, status: { ...t.status, state: "done" } } : t)) };
  };
  return { ...rig, client: { ...rig.client, listTerminals } };
}

async function watchedGroup({ sendToLead, listQuota }: WatchOptions = {}): Promise<Watched> {
  const base = await (listQuota === undefined ? queuedGroup() : leadStoppedGroup());
  await base.core.addTerminal(LIAISON, { "orca.role": "liaison" });
  base.core.writeDocDirect("owg-index", { groups: [GROUP_ID] });
  const supervisor = new WorkGroupSupervisor({
    herdrClient: base.client, herdrDispatch: base.dispatch, boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    roles: [], aiPrograms: [], accountBindings: [], enablePeriodicPatrol: false, getLocalCoreId: () => null, logger: createNoopLogger(),
    ...(listQuota !== undefined ? { quotaService: { listQuota, resolveAgentQuotaAccount: () => null, dispose: () => undefined } } : {}),
  });
  return {
    rig: sendToLead === undefined ? base : { ...base, dispatch: { ...base.dispatch, sendToTerminal: sendToLead } },
    scan: async () => {
      await supervisor.patrol({ includeMainAhead: false });
      return base.core.sendsTo(LIAISON).map((send) => send.text).filter((text) => text.includes(" report "));
    },
  };
}

it("叫醒负责人很慢：没到点先不报占位，到点以后不等叫醒结束就报，只报一次", async () => {
  const sending = Promise.withResolvers<undefined>();
  const sent = Promise.withResolvers<undefined>();
  const { rig, scan } = await watchedGroup({
    sendToLead: async (params) => {
      sending.resolve(undefined);
      await sent.promise;
      return rig.core.dispatch.sendToTerminal(params);
    },
  });
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS - 1);
  expect(await scan()).toEqual([]);

  await vi.advanceTimersByTimeAsync(1);
  await sending.promise;
  expect(await scan(), "负责人那句还没发完").toEqual([expect.stringContaining("Recovered done report #1")]);

  sent.resolve(undefined);
  await seen;
  expect(await scan()).toHaveLength(1);
});

it("叫醒负责人失败：占位照样报一次", async () => {
  const { rig, scan } = await watchedGroup({ sendToLead: () => Promise.reject(new Error("send boom")) });
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  await scan();
  expect(await scan()).toEqual([expect.stringContaining("Recovered done report #1")]);
});

it("占位报过以后正式那句才到：再报一次正式的，两句各报一次", async () => {
  const { rig, scan } = await watchedGroup();
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  await seen;
  expect(await scan()).toHaveLength(1);
  await formal(rig, 1, 101);
  await scan();
  expect(await scan()).toEqual([expect.stringContaining("Recovered done report #1"), expect.stringContaining("Finished #101")]);
});

it.each([
  { what: "正式那句到了", issue: 101, left: ["Finished #101"] },
  { what: "正式那句被拒、占位已经撤掉", issue: 999, left: [] },
])("巡检读完收件箱去查额度，这期间$what、等待也到点了：手里那份旧占位不报", async ({ issue, left }) => {
  const asked = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<undefined>();
  const { rig, scan } = await watchedGroup({
    listQuota: async () => {
      asked.resolve(undefined);
      await answer.promise;
      throw new Error("quota boom");
    },
  });
  const seen = seeLabel(rig, 1);
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS - 1);
  const scanning = scan();
  await asked.promise;
  expect(inbox(rig), "前提：巡检读到的是占位").toMatchObject([{ recoveredFromLabel: true }]);
  await formal(rig, 1, issue);
  await vi.advanceTimersByTimeAsync(1);
  await seen;
  expect(inbox(rig).map((entry) => entry.summary)).toEqual(left);

  answer.resolve(undefined);
  await scanning;
  expect(await scan()).toEqual(left.map((summary): unknown => expect.stringContaining(summary)));
});

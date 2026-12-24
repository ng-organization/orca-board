import { WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema } from "@orca-board/contract";
import { describe, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { connectInboxPush } from "./work-group-inbox-changes.ts";
import { reportKeptDirectory, type KeptDirectory } from "./work-group-reap-notice.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-abc001");
const LEAD = "m1:t1";
const KEPT: KeptDirectory = { machineCode: "m1", path: "/srv/wt/one", branch: "feat/1", kind: "branch_changed", text: "moved" };

async function setup(inbox: unknown = { groupId: GROUP_ID, entries: [] }) {
  const core = new FakeWorkGroupCore("/srv/home");
  await core.addTerminal(LEAD, {}, "/srv/home");
  core.writeDocDirect(`owg-${GROUP_ID}`, {
    groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: 101, leadTerminalId: LEAD, configVersion: "0".repeat(64), createdAt: "2026-12-23T00:00:00.000Z", members: [], worktrees: [],
  });
  if (inbox !== null) core.writeDocDirect(`oin-${GROUP_ID}`, inbox);
  const warn = vi.fn();
  const deps = { herdrClient: core.client, herdrDispatch: core.dispatch, logger: { ...createNoopLogger(), warn }, nowIso: "2026-12-23T00:00:00.000Z" };
  const report = (kept: KeptDirectory, over: Partial<typeof deps> = {}) => reportKeptDirectory({ ...deps, ...over }, GROUP_ID, { byCode: new Map(), byName: new Map() }, kept);
  const entries = () => WorkGroupInboxDocSchema.parse(core.readDoc(`oin-${GROUP_ID}`).value).entries;
  return { core, warn, report, entries };
}

describe("没收的目录告诉负责人", () => {
  it("同一个目录同一个原因只写一条、叫一次；原因、目录或登记的分支变了再说", async () => {
    const { core, report, entries } = await setup();
    await report(KEPT);
    await report({ ...KEPT, text: "moved again" });
    expect(entries()).toMatchObject([{ seq: 1, from: "orca:reap", kind: "stuck", read: false, summary: "Kept /srv/wt/one on m1: moved" }]);
    expect(core.sendsTo(LEAD)).toHaveLength(1);
    await report({ ...KEPT, kind: "unpushed" });
    await report({ ...KEPT, path: "/srv/wt/two" });
    await report({ ...KEPT, branch: "feat/2" });
    expect(entries().map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(core.sendsTo(LEAD)).toHaveLength(4);
  });

  it("写进收件箱就告诉看板一次；没有新写的不推", async () => {
    const { core, report } = await setup();
    const publishInboxChanged = vi.fn();
    const close = new AbortController();
    connectInboxPush({ herdrClient: core.client, eventBus: { publishInboxChanged }, logger: createNoopLogger() }, close.signal);
    await report(KEPT);
    await report(KEPT);
    close.abort();
    expect(publishInboxChanged.mock.calls).toEqual([["repo:0123456789abcdef", GROUP_ID]]);
  });

  it("两处同时报同一件事：只写一条、叫一次", async () => {
    const { core, report, entries } = await setup();
    await Promise.all([report(KEPT), report(KEPT)]);
    expect(entries()).toHaveLength(1);
    expect(core.sendsTo(LEAD)).toHaveLength(1);
  });

  it("写提醒顺手清旧条目：清掉的上报记下号，最近那条「做完」留着", async () => {
    const read = (seq: number, role: string) => ({ id: `t5#${String(seq)}`, seq, time: "2026-12-23T00:00:00.000Z", from: "m1:t5", role, kind: "done", summary: "done", links: [], read: true });
    const { core, report, entries } = await setup({ groupId: GROUP_ID, entries: [read(1, "lead"), ...[...Array.from({ length: 51 }).keys()].map((index) => read(index + 2, "worker"))] });
    await report(KEPT);
    expect(entries().map((entry) => entry.id)).toContain("t5#1");
    expect(core.readDoc(`oin-${GROUP_ID}`).value).toMatchObject({ clearedSeqs: { t5: 3 } });
  });

  it("组已解散、收件箱没了：不重新建，也不叫", async () => {
    const { core, report } = await setup(null);
    await report(KEPT);
    expect(core.readDoc(`oin-${GROUP_ID}`).value ?? null).toBeNull();
    expect(core.sendsTo(LEAD)).toEqual([]);
  });

  it("叫不醒负责人只记日志，不抛错", async () => {
    const { core, warn, report, entries } = await setup();
    await report(KEPT, { herdrDispatch: { ...core.dispatch, sendToTerminal: () => Promise.reject(new Error("terminal is gone")) } });
    expect(entries()).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith("work_group_reap_notice_failed", expect.objectContaining({ path: KEPT.path, kind: KEPT.kind, error: "terminal is gone" }));
  });
});

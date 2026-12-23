// 合入消息写进收件箱：清旧条目时不动文档里别的字段，也不动没读过的。
import {
  ORCHESTRATION_MERGE_DEFAULTS, WORK_GROUP_INBOX_READ_RETENTION as RETENTION, WorkGroupInboxDocSchema, workGroupInboxDocName,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { deliverMergeTerminalReport } from "./work-group-merge-doc.ts";
import { GROUP_ID, NOW, queuedGroup } from "./work-group-report-test-fixture.ts";

const INBOX = workGroupInboxDocName(GROUP_ID);

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("写一条合入消息：清掉最早的已读，文档里别的字段原样留着", async () => {
  const rig = await queuedGroup();
  // 收件箱文档眼下没有别的字段，格式检查会拒收多出来的；这里放宽到收得下，只看写回去的内容。
  const loose = WorkGroupInboxDocSchema.loose();
  vi.spyOn(WorkGroupInboxDocSchema, "parse").mockImplementation((raw) => loose.parse(raw));
  const old = [...Array(RETENTION + 2).keys()].map((i) => ({
    id: `t5#${String(i + 1)}`, seq: i + 1, time: NOW, from: "m1:t5", role: "worker", kind: "done", summary: `done ${String(i + 1)}`, links: [], read: i > 0,
  }));
  rig.core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries: old, other: { kept: 7 } });

  const board = createMemoryBoard(rig.client);
  await deliverMergeTerminalReport({
    herdrClient: rig.client, herdrDispatch: rig.dispatch, boardService: board.boardService, store: board.store, logger: createNoopLogger(),
    githubMergeAdapter: { inspectPullRequestMergeState: () => Promise.reject(new Error("unused")), executePullRequestMerge: () => Promise.reject(new Error("unused")) },
    mergeConfig: ORCHESTRATION_MERGE_DEFAULTS, now: () => new Date(NOW), onReportAdvanced: () => undefined,
  }, {
    roundKey: "merge:round", groupId: GROUP_ID, prNumber: 42, repoSlug: "acme/widgets", prUrl: "https://github.com/acme/widgets/pull/42",
    headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "rebase", status: "merged", failedChecks: [],
  });
  await board.close();

  expect(rig.core.readDoc(INBOX).value).toEqual({
    groupId: GROUP_ID, other: { kept: 7 },
    entries: [old[0], ...old.slice(2), expect.objectContaining({ from: "orca:merge", kind: "done", read: false })],
  });
});

// 用命令记一笔时后台自己填的几样（#1351）：仓库名、从凭证认出的终端、是不是负责人。权限和去重在 work-journal-write.test.ts；
// 这里另有独立审查打回后补的两样：编号和去重都不跨组，同一次重发不受审查终端在不在影响。
import { randomUUID } from "node:crypto";
import type { Identity } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createWorkJournalService, type WorkJournalServiceDeps } from "./work-journal-service.ts";

const PROJECT = "repo:0123456789abcdef";
const GROUP = "wg-101-abc123";
const OTHER_GROUP = "wg-102-def456";
const COMMIT = "a".repeat(40);
const NOW = "2026-12-20T08:00:00.000Z";
const ROLE: Identity = { kind: "role", role: "worker", machineCode: "m1", projectId: PROJECT, workGroupId: `m1:${GROUP}`, issueNumber: 101 };
const OTHER_ROLE: Identity = { kind: "role", role: "worker", machineCode: "m1", projectId: PROJECT, workGroupId: `m1:${OTHER_GROUP}`, issueNumber: 102 };

let store: StoragePort | null = null;
afterEach(() => { store?.close(); store = null; });

function openService(lookupRemoteRepo: () => Promise<string | null>) {
  store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const core = new FakeWorkGroupCore("/srv/work");
  for (const [groupId, issueNumber, leadTerminalId] of [[GROUP, 101, "m1:t1"], [OTHER_GROUP, 102, "m1:t2"]] as const) {
    core.writeDocDirect(`owg-${groupId}`, {
      groupId, projectId: PROJECT, issueNumber, issueQueue: [], completedIssues: [], leadTerminalId,
      configVersion: "0".repeat(64), createdAt: NOW, members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    });
  }
  const warn = vi.fn();
  const deps: WorkJournalServiceDeps = {
    store, herdrClient: core.client, boardService: {
      listMachineStates: () => [], getAgentRuntime: (agentId) => ({ summary: { terminalId: agentId.replace("agent-", "") } }),
    },
    projectResolver: { lookupRemoteRepo }, logger: { warn }, now: () => new Date(NOW),
  };
  return { service: createWorkJournalService(deps), warn, core };
}

const note = () => ({ kind: "mistake" as const, issue: 101, note: "忘了跑类型检查", requestId: randomUUID() });

it("仓库名照组的项目认；不在 GitHub 上写 null", async () => {
  const onGithub = openService(() => Promise.resolve("github.com/Acme/Widgets"));
  expect(await onGithub.service.note(ROLE, note())).toMatchObject({ ok: true, output: { entry: { repo: "acme/widgets" } } });
  const elsewhere = openService(() => Promise.resolve("git.example.com/acme/widgets"));
  expect(await elsewhere.service.note(ROLE, note())).toMatchObject({ ok: true, output: { entry: { repo: null } } });
});

it("查仓库名那一刻报错：照记，仓库写 null，日志留一条", async () => {
  const { service, warn } = openService(() => Promise.reject(new Error("resolver is down")));
  expect(await service.note(ROLE, note())).toMatchObject({ ok: true, output: { duplicate: false, entry: { repo: null } } });
  expect(warn).toHaveBeenCalledTimes(1);
});

it("终端从凭证绑的 AI 认，是不是负责人照花名册；凭证没绑就都留 null", async () => {
  const { service } = openService(() => Promise.resolve(null));
  expect(await service.note(ROLE, note(), "m1:agent-t1")).toMatchObject({ output: { entry: { terminalId: "m1:t1", isLead: true } } });
  expect(await service.note(ROLE, note(), "m1:agent-t9")).toMatchObject({ output: { entry: { terminalId: "m1:t9", isLead: false } } });
  expect(await service.note(ROLE, note())).toMatchObject({ output: { entry: { terminalId: null, isLead: null } } });
});

const verdict = (kind: "review_rejected" | "judge_passed", fields: Readonly<{ issue?: number; note?: string; commit?: string }> = {}) =>
  ({ kind, issue: 101, note: "看过了", requestId: randomUUID(), reviewTerminalId: "m1:t5", commit: COMMIT, ...fields });

type Service = ReturnType<typeof openService>["service"];
function notesOf(service: Service, identity: Identity, issue: number): readonly (string | null)[] {
  const listed = service.listByIssue(identity, { projectId: PROJECT, issue });
  return listed.ok ? listed.output.entries.map((entry) => entry.note) : [listed.code];
}

it.each(["review_rejected", "judge_passed"] as const)("两个组记同一个终端、同一个提交的 %s：各有一笔，互相看不到", async (kind) => {
  const { service, core } = openService(() => Promise.resolve(null));
  await core.addTerminal("m1:t5");

  const theirs = await service.note(OTHER_ROLE, verdict(kind, { issue: 102, note: "乙组的原文" }));
  const ours = await service.note(ROLE, verdict(kind, { note: "甲组的原文" }));

  expect(theirs).toMatchObject({ ok: true, output: { duplicate: false, entry: { groupId: OTHER_GROUP } } });
  expect(ours).toMatchObject({ ok: true, output: { duplicate: false, entry: { groupId: GROUP, note: "甲组的原文" } } });
  expect(notesOf(service, ROLE, 101)).toEqual(["甲组的原文"]);
  expect(notesOf(service, OTHER_ROLE, 102)).toEqual(["乙组的原文"]);
});

it("遇到重复、而存着的那笔不是本组的：报错，那笔的任何内容都不返回", async () => {
  const { service } = openService(() => Promise.resolve(null));
  const sent = note();
  await service.note(OTHER_ROLE, { ...sent, issue: 102, note: "乙组的原文" });

  const reply = await service.note(ROLE, sent);

  expect(reply.ok).toBe(false);
  expect(JSON.stringify(reply)).not.toContain("乙组的原文");
  expect(JSON.stringify(reply)).not.toContain(OTHER_GROUP);
  expect(notesOf(service, ROLE, 101)).toEqual([]);
});

it.each([
  { label: "记完以后审查终端没了", before: true, after: false },
  { label: "记的时候看不到审查终端、后来又看得到", before: false, after: true },
])("同一次重发是一笔：$label", async ({ before, after }) => {
  const { service, core } = openService(() => Promise.resolve(null));
  const listTerminal = async (listed: boolean): Promise<void> => {
    await (listed ? core.addTerminal("m1:t5") : core.remove("m1:t5"));
  };
  const sent = verdict("review_rejected");
  await listTerminal(before);
  const first = await service.note(ROLE, sent);
  await listTerminal(after);

  const again = await service.note(ROLE, sent);

  expect(again).toEqual({ ok: true, output: { entry: first.ok ? first.output.entry : null, duplicate: true } });
  expect(notesOf(service, ROLE, 101)).toHaveLength(1);
  expect(await service.note(ROLE, verdict("review_rejected", { commit: "b".repeat(40) }))).toMatchObject({ output: { duplicate: false } });
});

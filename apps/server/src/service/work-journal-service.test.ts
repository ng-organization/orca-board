// 用命令记一笔时后台自己填的几样（#1351）：仓库名、从凭证认出的终端、是不是负责人。权限和去重在 work-journal-write.test.ts。
import { randomUUID } from "node:crypto";
import type { Identity } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createWorkJournalService, type WorkJournalServiceDeps } from "./work-journal-service.ts";

const PROJECT = "repo:0123456789abcdef";
const GROUP = "wg-101-abc123";
const NOW = "2026-12-20T08:00:00.000Z";
const ROLE: Identity = { kind: "role", role: "worker", machineCode: "m1", projectId: PROJECT, workGroupId: `m1:${GROUP}`, issueNumber: 101 };

let store: StoragePort | null = null;
afterEach(() => { store?.close(); store = null; });

function openService(lookupRemoteRepo: () => Promise<string | null>) {
  store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const core = new FakeWorkGroupCore("/srv/work");
  core.writeDocDirect(`owg-${GROUP}`, {
    groupId: GROUP, projectId: PROJECT, issueNumber: 101, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1",
    configVersion: "0".repeat(64), createdAt: NOW, members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
  });
  const warn = vi.fn();
  const deps: WorkJournalServiceDeps = {
    store, herdrClient: core.client, boardService: {
      listMachineStates: () => [], getAgentRuntime: (agentId) => ({ summary: { terminalId: agentId.replace("agent-", "") } }),
    },
    projectResolver: { lookupRemoteRepo }, logger: { warn }, now: () => new Date(NOW),
  };
  return { service: createWorkJournalService(deps), warn };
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

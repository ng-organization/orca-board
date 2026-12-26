// 守门测试：#1419 交接补充，验证 [work_overview] 两项配置的值确实从 workOverviewService 接进取数。
import { WORK_GROUPS_INDEX_DOC_NAME } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { getWorkJournal } from "../adapters/sqlite/sqlite-work-journal.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import { FakeGithub, REMOTE } from "./work-overview-github-test-fixture.ts";
import { part } from "./work-overview.part.ts";

const PROJECT = "repo:0123456789abcdef";
const HOUR_MS = 60 * 60 * 1_000;

it("[work_overview] 的 github_refresh_seconds 和 merged_hours 确实接进取数，不是写死默认值", async () => {
  let nowMs = Date.parse("2026-12-20T18:00:00.000Z");
  const iso = (offsetMs: number): string => new Date(nowMs + offsetMs).toISOString();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const journal = getWorkJournal(store);
  const recordMerged = (issue: number, offsetMs: number): void => {
    journal.insert({
      id: `m-${String(issue)}`, kind: "merged", occurredAt: iso(offsetMs), precision: "exact", recordedAt: iso(offsetMs), source: "live",
      projectId: PROJECT, repo: "acme/widgets", groupId: "wg-1-abc123", issue, role: null, isLead: null, step: null,
      terminalId: null, agent: null, model: null, reportKind: null, prNumber: 900 + issue, commit: null, note: null,
    });
  };
  recordMerged(11, -1 * HOUR_MS);
  recordMerged(12, -3 * HOUR_MS);

  const github = new FakeGithub();
  github.setIssues([{ number: 101, title: "旧单名" }]);
  const core = new FakeWorkGroupCore("/srv/work");
  core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [] });

  const ctx = {
    config: { workOverview: { github_refresh_seconds: 300, merged_hours: 2 } },
    store,
    now: () => new Date(nowMs),
    logger: createNoopLogger(),
    githubCli: { readJson: github.readJson, readApi: github.readApi, dispose: () => undefined },
    projectResolver: { lookupRemoteRepo: () => Promise.resolve(REMOTE) },
    questionService: { listQuestions: () => Promise.resolve({ serverTime: iso(0), totalCount: 0, questions: [], groups: [] }) },
    boardService: {
      listAgents: () => ({
        serverTime: iso(0), latestSeq: 1,
        projects: [{ kind: "remote_repo", id: PROJECT, machineCode: null, name: "widgets", agents: [], terminals: [] }],
      }),
      listMachineStates: () => [],
      getMachineLabel: () => null,
      getAgentRuntime: () => null,
      getLocalCoreId: () => "hub-core-id",
    },
    herdrClient: {
      ...core.client,
      isConnected: () => true,
      listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
      listMachines: () => Promise.resolve([]),
      getDoc: ({ name }: { readonly name: string }) => Promise.resolve(core.readDoc(name)),
    },
  };

  const { service } = await part.create(z.custom<ServicePartDeps>().parse(ctx));
  const first = await service.getOverview();
  expect(first.githubRefreshSeconds).toBe(300);
  expect(first.justMerged).toMatchObject({ status: "ok", items: [{ issue: { number: 11 } }] });
  expect(first.inProgress).toMatchObject({ status: "ok" });
  expect(github.count("list")).toBe(2);

  github.setIssues([{ number: 101, title: "新单名" }]);
  nowMs += 61_000;
  await service.getOverview();
  expect(github.count("list"), "超过默认 60 秒但没到配置的 300 秒，不应重问").toBe(2);

  nowMs += 240_000;
  await service.getOverview();
  expect(github.count("list"), "超过配置的 300 秒后应该重问").toBe(4);
  store.close();
});

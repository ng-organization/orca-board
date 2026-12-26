// 验收测试：#1418 第二段，进度总览真起后台走通一条：假终端、假 gh、临时数据库摆出四块，走接口查，跟摆的一致。
// 每个来源的规则在 work-overview-sources*.test.ts、work-overview-build*.test.ts 里测，这里不重测。
// 后台用假 herdr-core；ORCA_TAILSCALE_BIN 指到假命令，碰不到这台机器上真的 Tailscale。
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectIdSchema, RemoteRepoProjectIdSchema, contractParts, parseJson, type AgentSummary } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HerdrClientHandlers } from "../adapters/herdr-types.ts";
import { getWorkJournal, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";
import { api, statusAndCode } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { FakeGithub, REMOTE } from "../service/work-overview-github-test-fixture.ts";
import { BoardStream } from "../testing/project-other-group-upgrade-test-fixture.ts";
import { FakeWorkGroupCore, toAddress } from "../testing/work-groups-805-core-test-fixture.ts";
import { PROJECT_ID, SETTLE, call, okJson } from "../testing/work-groups-805-test-fixture.ts";
import { roleToken } from "../testing/work-groups-855-test-fixture.ts";

const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;
const LEAD = "m1:t1";
const ASKER = "m2:t5";
const HOUR_MS = 60 * 60 * 1_000;
const PROJECT = { kind: "remote_repo", id: RemoteRepoProjectIdSchema.parse(PROJECT_ID), machineCode: null, name: "acme/widgets" } as const;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const hoursAgo = (hours: number): string => new Date(Date.now() - hours * HOUR_MS).toISOString();
const issueRef = (number: number, title: string): object => ({ projectId: PROJECT_ID, projectName: "acme/widgets", number, title });
const okBlock = (items: readonly object[], gaps: readonly object[] = []): object => ({ status: "ok", items, gaps, unrecordedCount: 0 });

interface World {
  readonly core: FakeWorkGroupCore;
  readonly github: FakeGithub;
  readonly boot: (configToml?: string) => Promise<RunningServer>;
  /** 终端报「停下来等你回答」。 */
  readonly block: (id: string) => Promise<void>;
}

function createWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "orca-work-overview-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const home = join(root, "home");
  const tailscale = join(root, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(tailscale, 0o755);
  const core = new FakeWorkGroupCore(root);
  const github = new FakeGithub();
  let handlers: HerdrClientHandlers | null = null;
  return {
    core, github,
    boot: async (configToml = "") => {
      mkdirSync(join(home, "config"), { recursive: true });
      writeFileSync(join(home, "config", "config.toml"), configToml, "utf8");
      const server = await startServer({
        configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home },
        boardDistDir: "", herdrDispatch: core.dispatch, sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
        herdrClient: { ...core.client, start: (given) => { handlers = given; return core.client.start(given); } },
        createGithubCliAdapter: () => ({ readJson: github.readJson, readApi: github.readApi, dispose: () => undefined }),
        projectResolver: { resolveProject: () => Promise.resolve(PROJECT), lookupRemoteRepo: () => Promise.resolve(REMOTE), clearCache: () => undefined },
      });
      cleanups.push(() => server.stop());
      return server;
    },
    block: async (id) => {
      const data = { status: { state: "blocked", app: "claude-code", kind: "question" }, reported: true, status_ms: Date.now() };
      await handlers?.onEvent({ seq: 1_000, type: "status", terminal: toAddress(id), machine: "box2", data });
    },
  };
}

function record(server: RunningServer, entry: Pick<JournalEntry, "kind" | "issue" | "occurredAt" | "groupId"> & Partial<JournalEntry>): void {
  getWorkJournal(server.store).insert({
    id: `entry-${String(entry.issue)}`, precision: "exact", recordedAt: new Date().toISOString(), source: "live", projectId: ProjectIdSchema.parse(PROJECT_ID),
    repo: "acme/widgets", role: null, isLead: null, step: null, terminalId: null, agent: null, model: null, reportKind: null, prNumber: null,
    commit: null, note: null, ...entry,
  });
}

/** 等看板把那个 AI 列成「在等你」、归进组里。 */
function waitForAsker(server: RunningServer, groupId: string): Promise<AgentSummary> {
  return vi.waitFor(() => {
    const agents = server.boardService.listAgents({ kind: "owner" }).projects.flatMap((project) => project.agents);
    const found = agents.find((agent) => agent.terminalId === ASKER && agent.status === "waiting" && agent.groupLabel === groupId);
    if (found === undefined) throw new Error("看板上还没有等你的那个 AI");
    return found;
  }, SETTLE);
}

async function overviewText(server: RunningServer): Promise<string> {
  const result = await call(server, "GET", "/work-overview");
  okJson(result, "workGroups.overview");
  return result.text;
}

/** 两个页面同时查：GitHub 先不回答，等两个请求都进了后台再放行。 */
async function twoPagesAtOnce(server: RunningServer, github: FakeGithub): Promise<readonly [string, string]> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  github.gate = promise;
  const loading = [overviewText(server), overviewText(server)] as const;
  await expect.poll(() => github.count("list"), SETTLE).toBeGreaterThan(0);
  // 第一轮还卡着时另做一次查询，好让第二个页面的请求也已经进了后台。
  okJson(await call(server, "GET", "/work-groups"), "workGroups.list");
  resolve(undefined);
  return Promise.all(loading);
}

it("四块各摆一条，接口返回的跟摆的一致；组解散后刚做完还在；只有交办人能查，两个页面同时查只问一轮，不带家目录和机器名", async () => {
  const { core, github, boot, block } = createWorld();
  await core.addTerminal(LEAD, { "orca.name": "负责人" });
  await core.addTerminal(ASKER, { "orca.name": "写取数的" });
  const startedAt = hoursAgo(2);
  const mergedAt = hoursAgo(1);
  const labeledAt = hoursAgo(5);
  github.setIssues([
    { number: 101, title: "进度总览的取数和缓存" }, { number: 102, title: "进度总览的页面" }, { number: 103, title: "左栏入口" },
    { number: 95, title: "样子图等你看", labels: ["ready-for-human"], timeline: [{ event: "labeled", label: "ready-for-human", at: labeledAt }] },
    { number: 90, title: "流水账的记和查", state: "CLOSED", closedAt: mergedAt },
  ]);
  const server = await boot();
  const started = okJson(await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 101, leadTerminalId: LEAD, issueQueue: [101, 102, 103] }), "workGroups.start");
  const { groupId } = z.looseObject({ groupId: z.string() }).parse(started);
  await core.setLabels(ASKER, { group: groupId, "orca.role": "worker" });
  record(server, { kind: "role_started", issue: 101, occurredAt: startedAt, groupId, step: "implement", terminalId: ASKER });
  record(server, { kind: "merged", issue: 90, occurredAt: mergedAt, groupId, prNumber: 901 });
  record(server, { kind: "merged", issue: 80, occurredAt: hoursAgo(25), groupId, prNumber: 801 });
  await block(ASKER);
  const asker = await waitForAsker(server, groupId);
  server.questionService.registerQuestion({ kind: "standalone_agent", agentId: asker.id, machineCode: asker.machineCode }, {
    source: "hook", kind: "ask_user", askUser: { items: [{ question: "旧的 /Users/alice/cache 还要不要？", multiSelect: false, allowFreeText: true, options: [] }] },
  });
  github.calls.length = 0;

  const [text, sameTime] = await twoPagesAtOnce(server, github);

  const overview = parseJson(text, WorkOverviewSchema);
  expect({ ...overview, generatedAt: null }).toEqual({
    generatedAt: null,
    githubRefreshSeconds: 60,
    waiting: {
      ...okBlock([
        {
          id: `agent/${asker.id}`, kind: "answer", unrecorded: false, question: "旧的 ~/cache 还要不要？", issue: issueRef(101, "进度总览的取数和缓存"), agentName: "写取数的",
          since: asker.statusSince, target: { type: "agent", agentId: asker.id },
        },
        {
          id: `review/${PROJECT_ID}#95`, kind: "review", unrecorded: false, question: "样子图等你看", issue: issueRef(95, "样子图等你看"), agentName: null,
          since: labeledAt, target: { type: "issue", projectId: PROJECT_ID, number: 95 },
        },
      ]),
      beforeUpdate: [],
    },
    inProgress: okBlock([{
      issue: issueRef(101, "进度总览的取数和缓存"), progress: { stage: "coding", since: startedAt, precision: "exact" }, children: [], childrenTotal: 0,
    }]),
    queued: okBlock([
      { issue: issueRef(102, "进度总览的页面"), waitingFor: { type: "group_predecessor", number: 101 } },
      { issue: issueRef(103, "左栏入口"), waitingFor: { type: "group_predecessor", number: 102 } },
    ]),
    justMerged: okBlock([{ issue: issueRef(90, "流水账的记和查"), prNumber: 901, mergedAt }]),
  });
  expect({ ...parseJson(sameTime, WorkOverviewSchema), generatedAt: null }).toEqual({ ...overview, generatedAt: null });
  expect(["list open", "list closed"].map((what) => github.count(what)), "两个页面同时查，一轮就够").toEqual([1, 1]);
  for (const secret of ["/Users/", "/home/", "alice", homedir(), hostname(), "box2", "hub-core"]) expect(text).not.toContain(secret);

  const denied = await Promise.all([api(server, "GET", "/work-overview", { token: roleToken(server, "worker", groupId) }), api(server, "GET", "/work-overview")]);
  expect(denied.map(statusAndCode)).toEqual([{ status: 403, code: "FORBIDDEN" }, { status: 401, code: "UNAUTHORIZED" }]);
  expect(denied.map((result) => result.text).join("")).not.toContain("进度总览");

  okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, {}), "workGroups.disband");
  const after = parseJson(await overviewText(server), WorkOverviewSchema);
  expect(after.justMerged).toEqual(overview.justMerged);
  expect(after.queued).toEqual(okBlock([]));
});

it("配置写错，后台不启动，报错指明是哪一项", async () => {
  const { boot } = createWorld();
  await expect(boot("[work_overview]\ngithub_refresh_seconds = 60\nmerged_hours = 0\n")).rejects.toThrow("work_overview.merged_hours");
});

it("打回：开一个带排队的组，看板事件流里要有通知，总览的「排队中」才会自己更新", async () => {
  const { core, github, boot } = createWorld();
  await core.addTerminal(LEAD, { "orca.name": "负责人" });
  github.setIssues([{ number: 101, title: "队头" }, { number: 102, title: "排着的" }]);
  const server = await boot();
  const stream = await BoardStream.open(server, null);
  cleanups.push(() => { stream.close(); });

  const started = okJson(await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 101, leadTerminalId: LEAD, issueQueue: [101, 102] }), "workGroups.start");
  const { groupId } = z.looseObject({ groupId: z.string() }).parse(started);

  await vi.waitFor(() => {
    const changes = stream.frames.map((frame) => frame.data).filter((data) => data?.["kind"] === "inbox_changed");
    expect(changes).toContainEqual(expect.objectContaining({ projectId: PROJECT_ID, groupId }));
  }, { timeout: 2_000, interval: 20 });
});

it("打回：上一轮查询还在等 GitHub 时报上来的「要你定」，之后发起的查询里要有", async () => {
  const { core, github, boot } = createWorld();
  await core.addTerminal(LEAD, { "orca.name": "负责人" });
  github.setIssues([{ number: 101, title: "队头" }]);
  const server = await boot();
  const started = okJson(await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 101, leadTerminalId: LEAD }), "workGroups.start");
  const { groupId } = z.looseObject({ groupId: z.string() }).parse(started);
  github.calls.length = 0;
  const { promise, resolve } = Promise.withResolvers<undefined>();
  github.gate = promise;

  const before = overviewText(server);
  await expect.poll(() => github.count("list"), SETTLE).toBeGreaterThan(0);
  okJson(await call(server, "POST", `/work-groups/${groupId}/report`, {
    groupId, from: LEAD, seq: 1,
    report: { kind: "decide", question: "查询途中报上来的问题", options: ["甲", "乙"], recommendation: "甲", reason: "测试" },
  }), "workGroups.report");
  const after = overviewText(server);
  // 另做一次查询，好让第二个总览请求在放行前已经进了后台。
  okJson(await call(server, "GET", "/work-groups"), "workGroups.list");
  resolve(undefined);

  await before;
  expect(await after).toContain("查询途中报上来的问题");
});

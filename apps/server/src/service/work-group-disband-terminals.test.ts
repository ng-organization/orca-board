import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationSessionIdSchema, ORCA_BASE_ROLE_LABEL, ORCA_BASE_TERMINAL_NAME, WorkGroupDocGroupIdSchema } from "@orca-board/contract";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { HerdrTerminalSchema, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { boot, createHarness, okJson, report, runCleanups } from "../testing/work-groups-805-test-fixture.ts";
import { closedRecords } from "../testing/work-groups-close-members-record-test-fixture.ts";
import { CloseScene, GROUP_ID, LEAD, TICKET } from "../testing/work-groups-close-members-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn } from "../testing/work-group-memory-spawn-test-fixture.ts";
import { findOwnLead, findSpared, findUnusedBase } from "./work-group-disband-terminals.ts";
import { reapMergedIssueResources } from "./work-group-reap.ts";

afterEach(async () => { await closeMemorySpawns(); await runCleanups(); });

const GROUP = WorkGroupDocGroupIdSchema.parse("wg-101-unit02");
const OTHER = "wg-102-other2";
const machineCtx = { byCode: new Map(), byName: new Map() };
const terminal = (address: string, extra: Partial<HerdrTerminal> = {}): HerdrTerminal => HerdrTerminalSchema.parse({ address, cwd: "/srv", state: "live", created_ms: 0, ...extra });
const base = terminal("t5", { name: ORCA_BASE_TERMINAL_NAME, labels: { "orca.role": ORCA_BASE_ROLE_LABEL } });
const child = (address: string, group: string, extra: Partial<HerdrTerminal> = {}) => terminal(address, { parent: "t5", labels: { group, "orca.managed": "1" }, ...extra });

describe("解散时关哪些不在花名册里的终端 (#1380)", () => {
  it.each([
    { when: "本组起的", lead: child("t1", GROUP), own: "t1" },
    { when: "借来的，只带了本组标签", lead: terminal("t1", { labels: { group: GROUP } }), own: undefined },
    { when: "别的组的", lead: child("t1", OTHER), own: undefined },
    { when: "已经结束", lead: child("t1", GROUP, { state: "finished" }), own: undefined },
  ])("负责人是$when → $own", ({ lead, own }) => {
    expect(findOwnLead({ groupId: GROUP, leadTerminalId: "m1:t1" }, [lead], machineCtx)?.address).toBe(own);
  });

  it.each([
    { when: "没有别的组、下面没人", terminals: [base], others: [], found: "t5" },
    { when: "下面的人都结束了", terminals: [base, child("t2", OTHER, { state: "finished" })], others: [], found: "t5" },
    { when: "下面还有本组的人", terminals: [base, child("t1", GROUP)], others: [], found: undefined },
    { when: "下面还有别的终端", terminals: [base, terminal("t2", { parent: "t5" })], others: [], found: undefined },
    { when: "还有别的组，负责人是借来的、不在底座下面", terminals: [base, terminal("t2")], others: ["m1:t2"], found: undefined },
    { when: "同名但不是底座", terminals: [terminal("t5", { name: ORCA_BASE_TERMINAL_NAME })], others: [], found: undefined },
  ])("底座：$when → $found", ({ terminals, others, found }) => {
    expect(findUnusedBase({ otherRosters: others.map((leadTerminalId) => ({ leadTerminalId })), terminals, machineCtx })?.address).toBe(found);
  });
});

describe("刚起还没送任务的人不关 (#1380)", () => {
  const tree = [terminal("t1"), terminal("t2", { parent: "t1" }), terminal("t3", { parent: "t2" }), terminal("t4", { parent: "t1" })];

  it.each([
    { starting: ["m1:t3"], spared: ["t1", "t2", "t3"] },
    { starting: ["m1:t4"], spared: ["t1", "t4"] },
    { starting: [], spared: [] },
  ])("正在起的是 $starting → 他和他的上级 $spared 都留下", ({ starting, spared }) => {
    const isSpared = findSpared(new Set(starting), tree, machineCtx);
    expect(tree.map((item) => item.address).filter(isSpared)).toEqual(spared);
  });

  it("任务还没送到就解散：他的终端不关，投放目录不删", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delivering = "";
    const env = await startMemorySpawn({
      wrap: ({ client, dispatch }) => {
        const send = dispatch.sendToTerminal.bind(dispatch);
        dispatch.sendToTerminal = async (params) => { delivering = params.terminal; await gate; return send(params); };
        return { client, dispatch };
      },
    });
    const group = await env.startGroup();
    const spawned = env.spawn(group, { role: "worker", name: "wk", prompt: "Implement step 1.", machine: "m1" });
    await vi.waitFor(() => { expect(delivering).not.toBe(""); });
    const before = env.wiring.spawn.devices.execs.length;

    const answer = await env.send("POST", `/work-groups/${group}/disband`, {});

    expect(answer.status, answer.text).toBe(200);
    expect((await env.core.client.listTerminals(false)).terminals.map((item) => item.address)).toContain(delivering);
    expect(env.wiring.spawn.devices.execs.slice(before).filter((rec) => rec.argv[0] === "rm")).toEqual([]);
    release();
    await spawned;
  });

  it.each([
    { starting: ["m1:t11"], live: ["t1", "t11"] },
    { starting: [], live: ["t1"] },
  ])("单子合入时正在起的是 $starting → 剩下 $live", async ({ starting, live }) => {
    const scene = new CloseScene();
    scene.tree("101-starting");
    await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET });
    await scene.seed();
    const { client, dispatch } = scene.ports();
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });

    await reapMergedIssueResources(
      { herdrClient: client, herdrDispatch: dispatch, boardService: { listMachineStates: () => [] }, store, logger: createNoopLogger(), nowIso: "2026-12-23T00:00:00.000Z", activeSpawningAgentIds: new Set(starting) },
      { groupId: GROUP_ID, completedIssue: TICKET },
    );

    expect(await scene.live()).toEqual(live);
  });
});

describe("对话编号从后台递到按单回收 (#1380)", () => {
  const SESSION = "0f0e0d0c-1111-4222-8333-444455556666";
  const locator: SessionLocatorPort = {
    locate: ({ provider }) => Promise.resolve({ kind: "located", session: { provider, sessionId: ConversationSessionIdSchema.parse(SESSION), filePath: "/srv/known.jsonl", fullFilePath: null, fileExists: true } }),
  };

  // 定时巡检也会关人，它还拿不到定位器（要经 supervisor 接，另一张单）；这里只看报做完触发的那次回收。
  it("启动参数里没写编号，后台找得到 → 留底里有", async () => {
    const scene = new CloseScene();
    scene.tree("101-located");
    await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET });
    // 起后台时他还忙着，开机那轮巡检关不了他。
    scene.setFacts("m1:t11", { argv: ["claude"], status: { state: "working", app: "claude-code" } });
    await scene.seed();
    const { root } = await createHarness();
    const { server } = await boot({ core: scene.core, root }, undefined, scene.ports(), { sessionLocator: locator });

    await vi.waitFor(() => { expect(scene.notices("m1:t11")).toHaveLength(1); });
    scene.setFacts("m1:t11", { argv: ["claude"], status: { state: "done", app: "claude-code" } });

    okJson(await report(server, GROUP_ID, LEAD, 1, { kind: "done", summary: "done", links: ["https://example.com/pull/701"], evidence: "merged", issueNumber: TICKET }), "lead done");

    await vi.waitFor(() => {
      expect(JSON.stringify(closedRecords(scene.rosterText(), "m1:t11"))).toContain(SESSION);
    });
  });
});

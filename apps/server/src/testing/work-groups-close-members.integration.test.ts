// 验收测试：起真后台走一遍——负责人经 HTTP 报 done，单子已合入。假 herdr-core + 假 git，不碰真终端。
// - 对话编号要靠后台才取得到，放在这里：启动参数里和后台找对话的那条路都给同一个编号，实现从哪条取都行；
// - 后台还有活的人不关，这条最容易出事，也从真后台走一遍。
// 夹具见 work-groups-close-members-test-fixture.ts。
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { RunningServer } from "../index.ts";
import { boot, createHarness, okJson, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import { closedRecords, keysTo, valueAt } from "./work-groups-close-members-record-test-fixture.ts";
import { CloseScene, GROUP_ID, LEAD, TICKET } from "./work-groups-close-members-test-fixture.ts";

afterEach(runCleanups);

const SESSION = "0f0e0d0c-1111-4222-8333-444455556666";
/** 报 done 等回收跑完才应答，这里只留一点余量。 */
const SOON = { timeout: 1_000, interval: 20 };
const KNOWN_CWD = "/srv/known";

/** 只认得在 KNOWN_CWD 里的那个人的对话，别人的都找不到。 */
const locator: SessionLocatorPort = {
  locate: ({ provider, cwd }) => Promise.resolve(cwd === KNOWN_CWD
    ? { kind: "located", session: { provider, sessionId: ConversationSessionIdSchema.parse(SESSION), filePath: "/srv/known.jsonl", fullFilePath: null, fileExists: true } }
    : { kind: "empty" }),
};

async function openServer(scene: CloseScene): Promise<RunningServer> {
  await scene.seed();
  const { root } = await createHarness();
  return (await boot({ core: scene.core, root }, undefined, scene.ports(), { sessionLocator: locator })).server;
}

async function leadDone(server: RunningServer): Promise<void> {
  const body = { kind: "done", summary: `Done #${String(TICKET)}`, links: ["https://example.com/pull/701"], evidence: "merged", issueNumber: TICKET };
  okJson(await report(server, GROUP_ID, LEAD, 1, body), "lead done");
}

describe("标准：关掉的人，花名册里留着对话编号；取不到照样关，写明没取到", () => {
  it("一个取得到、一个取不到：两个都关；取得到的写着编号，取不到的同一处写明没有", async () => {
    const scene = new CloseScene();
    scene.tree("101-sessions");
    await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: KNOWN_CWD });
    await scene.member("m1:t12", { labelTicket: TICKET, stagedTicket: TICKET, cwd: "/srv/unknown", role: "reviewer" });
    scene.setFacts("m1:t11", { argv: ["claude", "--model", "claude-opus-5-6", "--session-id", SESSION] });
    const server = await openServer(scene);

    await leadDone(server);

    await vi.waitFor(async () => { expect(await scene.live(), "负责人还在，两个人都关了").toEqual(["t1"]); }, SOON);
    const [known] = closedRecords(scene.rosterText(), "m1:t11");
    const [unknown] = closedRecords(scene.rosterText(), "m1:t12");
    const keys = keysTo(known, SESSION) ?? [];
    expect(keys, `留底里要有对话编号：${JSON.stringify(known)}`).not.toEqual([]);
    expect(valueAt(unknown, keys), `没取到也要写明，不能整项不写：${JSON.stringify(unknown)}`).not.toBeUndefined();
    expect(JSON.stringify(unknown), "不能张冠李戴").not.toContain(SESSION);
  });
});

describe("标准：后台还有命令在跑的人不关", () => {
  it("终端已经 done、后台任务还在跑 → 人和目录都在，没发过关终端命令，负责人收到是谁", async () => {
    const scene = new CloseScene();
    const tree = scene.tree("101-busy");
    await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: tree.path });
    scene.setFacts("m1:t11", { status: { state: "done", app: "claude-code" }, records: { b5f6g7h8i: { state: "working", app: "claude-code", title: "pnpm run check" } } });
    const server = await openServer(scene);

    await leadDone(server);

    await vi.waitFor(() => { expect(scene.notices("m1:t11")).toHaveLength(1); }, SOON);
    expect({ live: await scene.live(), closed: scene.closed(), tree: tree.exists }).toEqual({ live: ["t1", "t11"], closed: [], tree: true });
  });
});

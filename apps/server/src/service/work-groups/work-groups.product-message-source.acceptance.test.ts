// 验收测试（#1331）：产品自己发给 AI 的话带来源外壳。
// 第 3 条（七处逐个断言真正交给 hc 的文字）、第 1 条（产品转的上报不再进原话库）。
// 话都从真的服务函数发出，落到假连接上；不看 sendToTerminal 的参数，那一层看不出有没有外壳。
import { DEFAULT_LEAD_ROLE_ID, WorkGroupRosterDocSchema, workGroupRosterDocName, type AiProgramEntry } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { productEnvelope } from "../../adapters/herdr/herdr-wire-test-fixture.ts";
import { RECORD_SHAPES, buildQuoteCorpus, removeQuoteCorpora } from "../../adapters/herdr/owner-quote-transcript-test-fixture.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import { relaunchHostInput } from "../../testing/work-group-relaunch-host-test-fixture.ts";
import { FakeWorkGroupCore } from "../../testing/work-groups-805-core-test-fixture.ts";
import { QuotaRelaunchThrottle, relaunchQuotaExhaustedLead } from "../work-group-supervisor-relaunch.ts";
import { pushNoticesToLiveLiaisons } from "../work-group-supervisor-scan.ts";
import {
  OWNER, PROJECT_ID, PULL_REQUEST_URL, RELAUNCH_LEAD_ROLE, WORKER,
  closeProductRigs, createProductRig, sendWorkerReport, startStaffedGroup, wireToCore,
} from "./product-message-test-fixture.ts";

afterEach(async () => {
  await closeProductRigs();
  removeQuoteCorpora();
});

const OPEN_TAG = '<hc from="orca-board">';
const CLOSE_TAG = "</hc>";

/** 发到 `terminal` 的只有一条，整条包在外壳里；返回外壳里面的话。 */
function onlyEnvelopeBody(sent: readonly string[]): string {
  expect(sent).toHaveLength(1);
  const [text = ""] = sent;
  expect(text.slice(0, OPEN_TAG.length)).toBe(OPEN_TAG);
  expect(text.slice(-CLOSE_TAG.length)).toBe(CLOSE_TAG);
  return text.slice(OPEN_TAG.length, -CLOSE_TAG.length);
}

describe("第 3 条：七处产品发的都带外壳（工作组服务）", () => {
  it("第 3 条之一：派活角色的第一句话", async () => {
    const { service, wire } = await createProductRig();
    const event = "Split the demo issue into blocks and start the groups.";
    const res = await service.dispatchWorkGroups(OWNER, { projectId: PROJECT_ID, event });
    if (!res.ok) throw new Error(JSON.stringify(res));
    const body = onlyEnvelopeBody(wire.sentTexts(res.output.address));
    expect(body.endsWith(`\n\n${event}`)).toBe(true);
  });

  it("第 3 条之二：负责人的第一句话", async () => {
    const { core, service, wire } = await createProductRig();
    const prompt = "Take the demo block and report when the checks are green.";
    const res = await service.startWorkGroup(OWNER, { projectId: PROJECT_ID, issueNumber: 501, leadRole: DEFAULT_LEAD_ROLE_ID, prompt });
    if (!res.ok) throw new Error(JSON.stringify(res));
    const roster = WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(res.output.groupId)).value);
    const body = onlyEnvelopeBody(wire.sentTexts(roster.leadTerminalId.replace(/^m1:/u, "")));
    expect(body.endsWith(`\n\n${prompt}`)).toBe(true);
  });

  it("第 3 条之三：派活角色上报后叫醒对接", async () => {
    const { core, service, wire } = await createProductRig();
    await core.addTerminal("t8", { "orca.role": "liaison", "orca.project": PROJECT_ID });
    await core.addTerminal("t9", { "orca.role": "dispatcher", "orca.dispatch": "dispatch-demo", "orca.project": PROJECT_ID });
    const res = await service.reportDispatch(OWNER, {
      from: "m1:t9", seq: 1, report: { kind: "done", summary: "three groups are running", links: [PULL_REQUEST_URL], evidence: "listed" },
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(wire.sentTexts("t8")).toEqual([productEnvelope("[oin-dispatch] m1:t9 (dispatcher) done #1: three groups are running")]);
  });

  it("第 3 条之四：推进队列并把上报转给负责人", async () => {
    const rig = await createProductRig();
    const groupId = await startStaffedGroup(rig, [501, 502, 503]);
    await sendWorkerReport(rig, groupId, "finished the first block", 501);
    const forwarded = productEnvelope(`[${groupId}] ${WORKER} (worker) done #1: #501 finished the first block`);
    expect(rig.wire.sentTexts("t1"), "工人报做完只转述，不推进队列").toEqual([forwarded]);

    const res = await rig.service.reportWorkGroup(OWNER, {
      groupId, from: "m1:t1", seq: 1,
      report: { kind: "done", summary: "merged the first block", links: [PULL_REQUEST_URL], evidence: "checks green", issueNumber: 501 },
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    const advanced = productEnvelope(
      `[${groupId}] m1:t1 (lead) done #1: merged the first block\n`
      + "Issue #501 completed. Remaining queue: #502, #503. Please continue with #502.",
    );
    expect(rig.wire.sentTexts("t1"), "负责人报做完才推进队列").toEqual([forwarded, advanced]);
    expect(rig.wire.sentTexts(), "两条都只发给负责人").toEqual([forwarded, advanced]);
  });

  it("第 3 条之五：合并结果", async () => {
    const rig = await createProductRig();
    const groupId = await startStaffedGroup(rig);
    const res = await rig.service.mergeWorkGroup(OWNER, { groupId, pr: 42, wait: true });
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.output.status).toBe("merged");
    expect(rig.wire.sentTexts("t1")).toEqual([productEnvelope(`[${groupId}] merge PR #42 merged: ${res.output.summary}`)]);
  });
});

describe("第 3 条：七处产品发的都带外壳（守望那一侧）", () => {
  it("第 3 条之六：换账号重起后给新负责人的接手提示", async () => {
    const core = new FakeWorkGroupCore("/tmp/orca-product-message");
    const wire = wireToCore(core);
    const groupId = "wg-501-demo01";
    await core.addTerminal("t1", { group: groupId, "orca.role": "lead", "orca.account": "acct-alpha" });
    const roster = WorkGroupRosterDocSchema.parse({
      groupId, projectId: PROJECT_ID, issueNumber: 501, leadTerminalId: "t1", configVersion: "a".repeat(64),
      createdAt: "2026-12-20T07:00:00.000Z", members: [], worktrees: [],
    });
    core.writeDocDirect(workGroupRosterDocName(groupId), roster);
    const { terminals } = await core.client.listTerminals(true);
    const leadTerminal = terminals[0];
    if (leadTerminal === undefined) throw new Error("fake core has no lead terminal");
    const aiProgram: AiProgramEntry = {
      id: "claude_code", mode: "cli", defaultMachine: "m1", adapter: "builtin:claude_code", command: ["claude"],
      modelVendorRules: { claude: "anthropic" }, statusReporting: "osc7501",
    };
    const res = await relaunchQuotaExhaustedLead({
      roster, inbox: [], leadTerminal, leadRole: RELAUNCH_LEAD_ROLE, aiProgram, machineId: "m1", terminals,
      accountBindings: ["acct-alpha", "acct-bravo"].map((accountAlias) => ({ machineId: "m1", accountAlias, adapter: "custom", command: "acct-run" })),
      throttle: new QuotaRelaunchThrottle({ gapMinutes: 30 }), ...relaunchHostInput(core, wire), reason: "plan limit reached",
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.takeoverPrompt).toContain("# Lead Takeover Context");
    expect(wire.sentTexts(res.newTerminalAddress)).toEqual([productEnvelope(res.takeoverPrompt)]);
  });

  it("第 3 条之七：守望提醒", async () => {
    const core = new FakeWorkGroupCore("/tmp/orca-product-message");
    const wire = wireToCore(core);
    await core.addTerminal("t8", { "orca.role": "liaison" });
    await pushNoticesToLiveLiaisons({
      notices: [{ kind: "lead_stalled", dedupeKey: "stall-demo", time: "2026-12-20T08:00:00.000Z", summary: "lead has been idle for 25 minutes", groupId: "wg-501-demo01", links: [] }],
      terminals: (await core.client.listTerminals(true)).terminals, liaisonPushedKeys: new Set(), herdrDispatch: wire.dispatch, logger: createNoopLogger(),
    });
    expect(wire.sentTexts("t8")).toEqual([productEnvelope("[orca:supervisor] lead_stalled [wg-501-demo01]: lead has been idle for 25 minutes")]);
  });
});

describe("第 1 条：产品转的上报不再进原话库", () => {
  const FILE_NAME = "packages/demo-kit/src/quokka-lantern/velvet-parade-orbit-timber-walnut.acceptance.integration.test.ts";

  it.each(RECORD_SHAPES)("第 1 条：上报里的独特文件名查不到（%s）", async (shape) => {
    const rig = await createProductRig();
    const groupId = await startStaffedGroup(rig);
    await sendWorkerReport(rig, groupId, `all checks are written, the new file is ${FILE_NAME}`);
    const sent = rig.wire.sentTexts("t1");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(FILE_NAME);
    expect(buildQuoteCorpus(shape, sent)(FILE_NAME)).toBe(false);
  });
});

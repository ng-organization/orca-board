import {
  AgentSummarySchema,
  PlainTerminalSummarySchema,
  SpawnWorkGroupOutputSchema,
  WorkGroupMemberRecordSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { SETTLE } from "../testing/work-group-memory-service-test-fixture.ts";
import {
  PRETEST_COMMIT,
  SINGLE_VENDOR_MODELS,
  buildSwitchToml,
  closeVendorSwitchHarnesses,
  startVendorSwitchHarness,
  type SwitchTomlSpec,
  type VendorSwitchHarness,
} from "./work-group-same-vendor-switch-test-fixture.ts";

afterEach(closeVendorSwitchHarnesses);

const DIFFERENT_VENDOR_PHRASE = /different(?:\s+model)?\s+vendor|不同(?:模型)?厂商|不同家/iu;
const SAME_VENDOR_PR_NOTE = /同家审查/u;
const ErrorBodySchema = z.object({ code: z.string(), message: z.string() });

interface MatrixCase {
  readonly label: string;
  readonly switchOn: boolean;
  readonly singleVendor: boolean;
  readonly workerModel: string;
  readonly targetRole: "reviewer" | "verifier";
  readonly workflowNode: "review" | "write_tests" | "judge";
  readonly targetModel: string;
  readonly workflowChecks: readonly string[] | undefined;
  readonly expectedOk: boolean;
  readonly expectedSameVendorReview: boolean;
  readonly expectedDegraded: boolean;
}

const INVARIANT_MATRIX: readonly MatrixCase[] = [
  {
    label: "开关关着、流程表保留审查节点旧项、两家齐备、同家同模型审查",
    switchOn: false,
    singleVendor: false,
    workerModel: "gemini-4-neon-high",
    targetRole: "reviewer",
    workflowNode: "review",
    targetModel: "gemini-4-neon-high",
    workflowChecks: ["vendor_differs_from_worker"],
    expectedOk: true,
    expectedSameVendorReview: true,
    expectedDegraded: false,
  },
  {
    label: "开关关着、流程表保留终判节点旧项、两家齐备、同家异模型终判",
    switchOn: false,
    singleVendor: false,
    workerModel: "gemini-helium-high",
    targetRole: "verifier",
    workflowNode: "judge",
    targetModel: "gemini-4-neon-high",
    workflowChecks: ["pretests_unchanged", "vendor_differs_from_worker"],
    expectedOk: true,
    expectedSameVendorReview: true,
    expectedDegraded: false,
  },
  {
    label: "开关关着、两家齐备、实际用了两家审查",
    switchOn: false,
    singleVendor: false,
    workerModel: "gemini-helium-high",
    targetRole: "reviewer",
    workflowNode: "review",
    targetModel: "claude-opus-5-5",
    workflowChecks: ["vendor_differs_from_worker"],
    expectedOk: true,
    expectedSameVendorReview: false,
    expectedDegraded: false,
  },
  {
    label: "开关开着、流程表清空审查节点检查、两家齐备、同家审查仍拦",
    switchOn: true,
    singleVendor: false,
    workerModel: "gemini-helium-high",
    targetRole: "reviewer",
    workflowNode: "review",
    targetModel: "gemini-4-neon-high",
    workflowChecks: [],
    expectedOk: false,
    expectedSameVendorReview: false,
    expectedDegraded: false,
  },
  {
    label: "开关开着、只装一家、同家异模型走既有降级而不打同家审查标",
    switchOn: true,
    singleVendor: true,
    workerModel: "gemini-helium-high",
    targetRole: "reviewer",
    workflowNode: "review",
    targetModel: "gemini-4-neon-high",
    workflowChecks: ["vendor_differs_from_worker"],
    expectedOk: true,
    expectedSameVendorReview: false,
    expectedDegraded: true,
  },
  {
    label: "开关开着、只装一家、同家同模型仍拒派",
    switchOn: true,
    singleVendor: true,
    workerModel: "gemini-4-neon-high",
    targetRole: "verifier",
    workflowNode: "write_tests",
    targetModel: "gemini-4-neon-high",
    workflowChecks: undefined,
    expectedOk: false,
    expectedSameVendorReview: false,
    expectedDegraded: false,
  },
];

function programForModel(model: string): "agy" | "claude_code" {
  return model.startsWith("claude-") ? "claude_code" : "agy";
}

function spawnPayload(
  role: "reviewer" | "verifier",
  workflowNode: "review" | "write_tests" | "judge",
): Readonly<Record<string, unknown>> {
  return {
    role,
    workflowNode,
    ...(workflowNode === "judge"
      ? {
          pretests: {
            repoPath: "/work/repo",
            pretestsCommit: PRETEST_COMMIT,
            headCommit: PRETEST_COMMIT,
          },
        }
      : {}),
  };
}

function matrixToml(item: MatrixCase): SwitchTomlSpec {
  const mustDiffer = item.switchOn ? ["worker"] : [];
  return {
    singleVendor: item.singleVendor,
    workerProgram: programForModel(item.workerModel),
    workerModel: item.workerModel,
    reviewerProgram: item.targetRole === "reviewer" ? programForModel(item.targetModel) : "agy",
    reviewerModel: item.targetRole === "reviewer" ? item.targetModel : "gemini-4-neon-high",
    verifierProgram: item.targetRole === "verifier" ? programForModel(item.targetModel) : "agy",
    verifierModel: item.targetRole === "verifier" ? item.targetModel : "gemini-4-neon-high",
    reviewerMustDiffer: mustDiffer,
    verifierMustDiffer: mustDiffer,
    ...(item.singleVendor
      ? {
          liaisonProgram: "agy",
          liaisonModel: "gemini-4-neon-high",
          sideReviewerProgram: "agy",
          sideReviewerModel: "gemini-4-neon-high",
        }
      : {}),
    ...(item.workflowNode === "review" && item.workflowChecks !== undefined
      ? { reviewNodeChecks: item.workflowChecks }
      : {}),
    ...(item.workflowNode === "judge" && item.workflowChecks !== undefined
      ? { judgeNodeChecks: item.workflowChecks }
      : {}),
  };
}

async function verifyAcceptedMatrixCase(
  harness: VendorSwitchHarness,
  groupId: string,
  item: MatrixCase,
  responseText: string,
  stagedOffset: number,
): Promise<void> {
  const parsed = parseJson(responseText, SpawnWorkGroupOutputSchema);
  expect(parsed.degradedToSameVendor, item.label).toBe(item.expectedDegraded);

  const member = harness.latestMember(groupId, item.targetRole);
  expect(member !== undefined, item.label).toBe(true);
  expect(Reflect.get(member ?? {}, "sameVendorReview") === true, item.label).toBe(item.expectedSameVendorReview);
  expect(member?.degradedToSameVendor === true, item.label).toBe(item.expectedDegraded);

  const terminal = await harness.terminalByAddress(member?.address ?? "");
  expect(terminal?.labels["orca.vendor.same_review"], item.label).toBe(
    item.expectedSameVendorReview ? "true" : undefined,
  );
  expect(terminal?.labels["orca.vendor.degraded"], item.label).toBe(item.expectedDegraded ? "true" : undefined);

  await expect.poll(
    () => Reflect.get(harness.boardAgent(parsed.terminalId) ?? {}, "sameVendorReview") === true,
    SETTLE,
  ).toBe(item.expectedSameVendorReview);

  const staged = harness.stagedRoleTextSince(stagedOffset);
  expect(DIFFERENT_VENDOR_PHRASE.test(staged), `${item.label}：章程是否含不同厂商要求`).toBe(item.switchOn);
  expect(SAME_VENDOR_PR_NOTE.test(staged), `${item.label}：章程是否要求在 PR 写同家审查`).toBe(
    item.expectedSameVendorReview,
  );
}

describe("不变量：跨厂商要求、角色说明与同家审查标记始终只由角色表 must_differ_vendor_from 与实际工人厂商决定", () => {
  it.each(INVARIANT_MATRIX)("$label", async (item) => {
    const harness = await startVendorSwitchHarness({
      toml: buildSwitchToml(matrixToml(item)),
      ...(item.singleVendor ? { installedModels: SINGLE_VENDOR_MODELS } : {}),
    });
    const groupId = await harness.startGroup();
    const workerRes = await harness.spawnHttp(groupId, { role: "worker" });
    expect(workerRes.status, workerRes.text).toBe(200);

    const stagedOffset = harness.wiring.spawn.writes.length;
    const res = await harness.spawnHttp(groupId, spawnPayload(item.targetRole, item.workflowNode));
    expect(res.status === 200, `${item.label}: ${res.text}`).toBe(item.expectedOk);
    if (item.expectedOk) {
      await verifyAcceptedMatrixCase(harness, groupId, item, res.text, stagedOffset);
    }
  });
});

describe("单处开关与流程表冲突容忍", () => {
  it("只把审查和验收的 must_differ_vendor_from 写空、流程表原封不动：装了两家时同家同模型也能在预写、审查、终判各节点起出来", async () => {
    const harness = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        workerProgram: "agy",
        workerModel: "gemini-4-neon-high",
        workerComplexProgram: "agy",
        workerComplexModel: "gemini-4-neon-high",
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        reviewerMustDiffer: [],
        verifierMustDiffer: [],
      }),
    });
    const groupId = await harness.startGroup();
    expect((await harness.spawnHttp(groupId, { role: "worker_complex" })).status).toBe(200);

    for (const step of [
      { ...spawnPayload("verifier", "write_tests"), name: "verifier-pre" },
      { ...spawnPayload("reviewer", "review"), name: "reviewer-main" },
      { ...spawnPayload("verifier", "judge"), name: "verifier-judge" },
    ]) {
      const res = await harness.spawnHttp(groupId, step);
      expect(res.status, res.text).toBe(200);
    }
  });

  it("角色表与流程表两边写得不一样时不报错，放行与拦截一律照角色表来", async () => {
    const roleOffWorkflowOn = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        reviewerMustDiffer: [],
        reviewNodeChecks: ["vendor_differs_from_worker"],
      }),
    });
    const g1 = await roleOffWorkflowOn.startGroup();
    expect((await roleOffWorkflowOn.spawnHttp(g1, { role: "worker" })).status).toBe(200);
    expect((await roleOffWorkflowOn.spawnHttp(g1, { role: "reviewer", workflowNode: "review" })).status).toBe(200);

    const roleOnWorkflowOff = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        reviewerMustDiffer: ["worker"],
        reviewNodeChecks: [],
      }),
    });
    const g2 = await roleOnWorkflowOff.startGroup();
    expect((await roleOnWorkflowOff.spawnHttp(g2, { role: "worker" })).status).toBe(200);
    const blocked = await roleOnWorkflowOff.spawnHttp(g2, { role: "reviewer", workflowNode: "review" });
    expect(blocked.status, blocked.text).toBe(400);
  });
});

describe("开关开着时保持既有拦截与单厂商降级", () => {
  it("默认开着且装了两家以上：同家审查和验收都被拒派、不自动降级，报错点名两个角色与共用厂商，且不留残余终端或名额", async () => {
    for (const role of ["reviewer", "verifier"] as const) {
      const harness = await startVendorSwitchHarness({
        toml: buildSwitchToml({
          reviewerProgram: "agy",
          reviewerModel: "gemini-4-neon-high",
          verifierProgram: "agy",
          verifierModel: "gemini-4-neon-high",
        }),
      });
      const groupId = await harness.startGroup();
      expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);
      const beforeRuns = harness.wiring.spawn.runs.length;
      const beforeWrites = harness.wiring.spawn.writes.length;

      const node = role === "reviewer" ? "review" : "write_tests";
      const res = await harness.spawnHttp(groupId, spawnPayload(role, node));
      expect(res.status, res.text).toBe(400);
      const err = parseJson(res.text, ErrorBodySchema);
      expect(err.code).toBe("INVALID_INPUT");
      expect(err.message).toContain(role);
      expect(err.message).toContain("worker");
      expect(err.message.toLowerCase()).toContain("google");
      expect(harness.wiring.spawn.runs.length).toBe(beforeRuns);
      expect(harness.wiring.spawn.writes.length).toBe(beforeWrites);
      expect(await harness.activeSlotHolders()).toEqual([]);
    }
  });

  it("默认开着但设备只装了一家：退到同家别的模型并带既有降级标记，不带同家审查标记；同模型仍拦", async () => {
    const harness = await startVendorSwitchHarness({
      installedModels: SINGLE_VENDOR_MODELS,
      toml: buildSwitchToml({
        singleVendor: true,
        workerProgram: "agy",
        workerModel: "gemini-helium-high",
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        liaisonProgram: "agy",
        liaisonModel: "gemini-4-neon-high",
        sideReviewerProgram: "agy",
        sideReviewerModel: "gemini-4-neon-high",
      }),
    });
    const groupId = await harness.startGroup(101);
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);

    const okRes = await harness.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" });
    expect(okRes.status, okRes.text).toBe(200);
    const out = parseJson(okRes.text, SpawnWorkGroupOutputSchema);
    expect(out.degradedToSameVendor).toBe(true);
    expect((out.warning ?? "").length).toBeGreaterThan(0);

    const member = harness.latestMember(groupId, "reviewer");
    expect(member?.degradedToSameVendor).toBe(true);
    expect(Reflect.get(member ?? {}, "sameVendorReview")).not.toBe(true);
    const terminal = await harness.terminalByAddress(member?.address ?? "");
    expect(terminal?.labels["orca.vendor.degraded"]).toBe("true");
    expect(terminal?.labels["orca.vendor.same_review"]).toBeUndefined();

    const sameModelGroup = await harness.startGroup(102);
    expect((await harness.spawnHttp(sameModelGroup, { role: "worker_complex" })).status).toBe(200);
    const sameModelRes = await harness.spawnHttp(sameModelGroup, { role: "verifier", workflowNode: "write_tests" });
    expect(sameModelRes.status, sameModelRes.text).toBe(400);
  });
});

describe("干到一半改开关：手上这张照锁住的做完，下一张才变", () => {
  it("同组排两张单时中途关掉开关：当前这张单照旧拦同家审查，结单推进到下一张后才放行同家审查", async () => {
    const sameVendorToml = (switchOn: boolean): string =>
      buildSwitchToml({
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        reviewerMustDiffer: switchOn ? ["worker"] : [],
        verifierMustDiffer: switchOn ? ["worker"] : [],
      });

    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(true) });
    const groupId = await harness.startGroup(101, [101, 102]);
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);

    await harness.setLiveToml(sameVendorToml(false));
    const stillLockedOn101 = await harness.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" });
    expect(stillLockedOn101.status, stillLockedOn101.text).toBe(400);

    await harness.reportDone(groupId, 1, 101);
    expect(harness.roster(groupId).issueNumber).toBe(102);

    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);
    const unlockedOn102 = await harness.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" });
    expect(unlockedOn102.status, unlockedOn102.text).toBe(200);
  });

  it("同组排两张单时中途打开开关，以及新开另一组：手上这张照旧放行，下一张单与新开的组按新开关拦截", async () => {
    const sameVendorToml = (switchOn: boolean): string =>
      buildSwitchToml({
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        reviewerMustDiffer: switchOn ? ["worker"] : [],
        verifierMustDiffer: switchOn ? ["worker"] : [],
      });

    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(false) });
    const queuedGroup = await harness.startGroup(201, [201, 202]);
    expect((await harness.spawnHttp(queuedGroup, { role: "worker" })).status).toBe(200);

    await harness.setLiveToml(sameVendorToml(true));

    const freshGroup = await harness.startGroup(301);
    expect((await harness.spawnHttp(freshGroup, { role: "worker" })).status).toBe(200);
    expect((await harness.spawnHttp(freshGroup, { role: "reviewer", workflowNode: "review" })).status).toBe(400);

    const stillAllowedOn201 = await harness.spawnHttp(queuedGroup, { role: "reviewer", workflowNode: "review" });
    expect(stillAllowedOn201.status, stillAllowedOn201.text).toBe(200);

    await harness.reportDone(queuedGroup, 1, 201);
    expect(harness.roster(queuedGroup).issueNumber).toBe(202);
    expect((await harness.spawnHttp(queuedGroup, { role: "worker" })).status).toBe(200);
    const blockedOn202 = await harness.spawnHttp(queuedGroup, { role: "reviewer", workflowNode: "review" });
    expect(blockedOn202.status, blockedOn202.text).toBe(400);
  });
});

describe("看板数据标记、契约保留与工人已退场后的同家判定", () => {
  it("契约解析保留名册成员、AI 摘要与普通终端摘要上的 sameVendorReview 字段，且普通终端贴上标签后看板同步带出", async () => {
    const baseMember = WorkGroupMemberRecordSchema.parse({
      role: "reviewer",
      terminalId: "m1:t9",
      address: "t9",
      deliveredReportSeq: 0,
      aiProgram: "agy",
      model: "gemini-4-neon-high",
    });
    const member = WorkGroupMemberRecordSchema.parse({ ...baseMember, sameVendorReview: true });
    expect(Reflect.get(member, "sameVendorReview")).toBe(true);

    const baseAgent = AgentSummarySchema.parse({
      id: "m1:t9",
      terminalId: "m1:t9",
      machineCode: "m1",
      machineLabel: null,
      projectId: "other",
      name: "审查",
      provider: "agy",
      status: "working",
      waitingKind: null,
      statusSince: "2026-12-20T00:00:00.000Z",
      activity: null,
      turnSeq: 1,
      conversationSeq: 1,
      parentTerminalId: null,
      roleLabel: "reviewer",
      groupLabel: "g1",
    });
    const agent = AgentSummarySchema.parse({ ...baseAgent, sameVendorReview: true });
    expect(Reflect.get(agent, "sameVendorReview")).toBe(true);

    const basePlain = PlainTerminalSummarySchema.parse({
      id: "m1:t3",
      machineCode: "m1",
      machineLabel: null,
      projectId: "other",
      name: "shell",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      title: "bash",
      command: "bash",
      startedAt: "2026-12-20T00:00:00.000Z",
    });
    const plain = PlainTerminalSummarySchema.parse({ ...basePlain, sameVendorReview: true });
    expect(Reflect.get(plain, "sameVendorReview")).toBe(true);

    const harness = await startVendorSwitchHarness();
    await harness.core.setLabels(harness.plainTerminalId, { "orca.vendor.same_review": "true" });
    await expect.poll(
      () => Reflect.get(harness.boardPlainTerminal(harness.plainTerminalId) ?? {}, "sameVendorReview") === true,
      SETTLE,
    ).toBe(true);
  });

  it("工人终端已结束后再起同家审查：名册、终端标签与 PR 角色说明仍按工人实际厂商打上同家审查标记", async () => {
    const harness = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        reviewerMustDiffer: [],
      }),
    });
    const groupId = await harness.startGroup();
    const workerOut = parseJson((await harness.spawnHttp(groupId, { role: "worker" })).text, SpawnWorkGroupOutputSchema);
    await harness.core.finish(workerOut.terminalId);

    const writeOffset = harness.wiring.spawn.writes.length;
    const revRes = await harness.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" });
    expect(revRes.status, revRes.text).toBe(200);
    const member = harness.latestMember(groupId, "reviewer");
    expect(Reflect.get(member ?? {}, "sameVendorReview")).toBe(true);
    const terminal = await harness.terminalByAddress(member?.address ?? "");
    expect(terminal?.labels["orca.vendor.same_review"]).toBe("true");
    expect(SAME_VENDOR_PR_NOTE.test(harness.stagedRoleTextSince(writeOffset))).toBe(true);
  });
});

describe("独立审查只认自己那一行", () => {
  it("关掉审查和验收不会关掉独立审查；只关独立审查能跟联络人同家且不放开组内审查和验收", async () => {
    const othersOff = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        liaisonProgram: "claude_code",
        liaisonModel: "claude-opus-5-5",
        sideReviewerProgram: "claude_code",
        sideReviewerModel: "claude-opus-5-5",
        reviewerMustDiffer: [],
        verifierMustDiffer: [],
        sideReviewerMustDiffer: ["liaison"],
      }),
    });
    const blockedSide = await othersOff.startSide({
      role: "side_reviewer",
      purpose: "blind check",
      prompt: "Review the plan independently.",
    });
    expect(blockedSide.ok, JSON.stringify(blockedSide)).toBe(false);

    const sideOnlyOff = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        liaisonProgram: "claude_code",
        liaisonModel: "claude-opus-5-5",
        sideReviewerProgram: "claude_code",
        sideReviewerModel: "claude-opus-5-5",
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        reviewerMustDiffer: ["worker"],
        verifierMustDiffer: ["worker"],
        sideReviewerMustDiffer: [],
      }),
    });
    const writeOffset = sideOnlyOff.wiring.spawn.writes.length;
    const allowedSide = await sideOnlyOff.startSide({
      role: "side_reviewer",
      purpose: "blind check",
      prompt: "Review the plan independently.",
    });
    expect(allowedSide.ok, JSON.stringify(allowedSide)).toBe(true);
    const sideStaged = sideOnlyOff.stagedRoleTextSince(writeOffset);
    expect(DIFFERENT_VENDOR_PHRASE.test(sideStaged)).toBe(false);
    expect(SAME_VENDOR_PR_NOTE.test(sideStaged)).toBe(false);

    const groupId = await sideOnlyOff.startGroup();
    expect((await sideOnlyOff.spawnHttp(groupId, { role: "worker" })).status).toBe(200);
    expect((await sideOnlyOff.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" })).status).toBe(400);
    expect((await sideOnlyOff.spawnHttp(groupId, { role: "verifier", workflowNode: "write_tests" })).status).toBe(400);
  });
});

describe("埋错能抓：三类常见偷懒写法各有专门用例变红", () => {
  it("抓流程表偷偷加回工人厂商检查：即使内存里的 workflow 节点强塞 vendor_differs_from_worker，角色表写空时仍放行", async () => {
    const harness = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        reviewerMustDiffer: [],
        verifierMustDiffer: [],
      }),
      patchTables: (loaded) => ({
        ...loaded,
        workflow: loaded.workflow.map((node) =>
          node.id === "review" || node.id === "judge"
            ? { ...node, checks: [...new Set([...node.checks, "vendor_differs_from_worker"])] }
            : node,
        ),
      }),
    });
    const groupId = await harness.startGroup();
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);
    expect((await harness.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" })).status).toBe(200);
    expect((await harness.spawnHttp(groupId, spawnPayload("verifier", "judge"))).status).toBe(200);
  });

  it("抓默认章程或默认角色简介写死不同厂商：覆盖层只改 must_differ_vendor_from 不改简介与章程，实际投放到设备的文本也不含不同厂商字样", async () => {
    const harness = await startVendorSwitchHarness({
      toml: [
        "[roles.reviewer]",
        "must_differ_vendor_from = []",
        "[roles.verifier]",
        "must_differ_vendor_from = []",
        "[roles.side_reviewer]",
        "must_differ_vendor_from = []",
      ].join("\n"),
    });
    const groupId = await harness.startGroup();
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);

    const reviewerOffset = harness.wiring.spawn.writes.length;
    expect((await harness.spawnHttp(groupId, { role: "reviewer", workflowNode: "review" })).status).toBe(200);
    expect(DIFFERENT_VENDOR_PHRASE.test(harness.stagedRoleTextSince(reviewerOffset))).toBe(false);

    const verifierOffset = harness.wiring.spawn.writes.length;
    expect((await harness.spawnHttp(groupId, spawnPayload("verifier", "judge"))).status).toBe(200);
    expect(DIFFERENT_VENDOR_PHRASE.test(harness.stagedRoleTextSince(verifierOffset))).toBe(false);

    const sideOffset = harness.wiring.spawn.writes.length;
    const side = await harness.startSide({
      role: "side_reviewer",
      purpose: "check summary and charter",
      prompt: "Check staged instructions.",
    });
    expect(side.ok, JSON.stringify(side)).toBe(true);
    expect(DIFFERENT_VENDOR_PHRASE.test(harness.stagedRoleTextSince(sideOffset))).toBe(false);
  });

  it("抓只看开关不看实际厂商：开关写空但工人与审查、验收分属不同家时，既不打同家审查数据标记，也不要求在 PR 写同家审查", async () => {
    const harness = await startVendorSwitchHarness({
      toml: buildSwitchToml({
        workerProgram: "claude_code",
        workerModel: "claude-sonnet-5-5-high",
        reviewerProgram: "agy",
        reviewerModel: "gemini-4-neon-high",
        verifierProgram: "agy",
        verifierModel: "gemini-4-neon-high",
        reviewerMustDiffer: [],
        verifierMustDiffer: [],
      }),
    });
    const groupId = await harness.startGroup();
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);

    for (const [role, node] of [
      ["reviewer", "review"],
      ["verifier", "write_tests"],
    ] as const) {
      const offset = harness.wiring.spawn.writes.length;
      const res = await harness.spawnHttp(groupId, spawnPayload(role, node));
      expect(res.status, res.text).toBe(200);
      const out = parseJson(res.text, SpawnWorkGroupOutputSchema);
      const member = harness.latestMember(groupId, role);
      expect(Reflect.get(member ?? {}, "sameVendorReview")).not.toBe(true);
      const terminal = await harness.terminalByAddress(member?.address ?? "");
      expect(terminal?.labels["orca.vendor.same_review"]).toBeUndefined();
      await expect.poll(
        () => Reflect.get(harness.boardAgent(out.terminalId) ?? {}, "sameVendorReview") === true,
        SETTLE,
      ).toBe(false);
      expect(SAME_VENDOR_PR_NOTE.test(harness.stagedRoleTextSince(offset))).toBe(false);
    }
  });
});

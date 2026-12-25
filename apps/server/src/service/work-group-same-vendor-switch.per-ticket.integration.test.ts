import type { Identity } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { OWNER } from "../testing/work-group-memory-service-test-fixture.ts";
import {
  buildSwitchToml,
  closeVendorSwitchHarnesses,
  startVendorSwitchHarness,
} from "./work-group-same-vendor-switch-test-fixture.ts";

afterEach(closeVendorSwitchHarnesses);

const REVIEW = { role: "reviewer", workflowNode: "review" } as const;

function sameVendorToml(switchOn: boolean): string {
  const mustDiffer = switchOn ? ["worker"] : [];
  return buildSwitchToml({
    reviewerProgram: "agy",
    reviewerModel: "gemini-4-neon-high",
    reviewerMustDiffer: mustDiffer,
    verifierProgram: "agy",
    verifierModel: "gemini-4-neon-high",
    verifierMustDiffer: mustDiffer,
  });
}

describe("同一个组里两张单并着干：开关和同家审查的标都按单认", () => {
  // ADR 0033 第 6 节：一张单起过任何一个角色就算开始，前一张做完不会改掉后一张的配置。
  it.each([
    { name: "开着时开工、中途关掉", startedOn: true, status: 400 },
    { name: "关着时开工、中途打开", startedOn: false, status: 200 },
  ])("后一张已经开工（$name），前一张报完以后，后一张的审查照它开工时的开关", async ({ startedOn, status }) => {
    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(startedOn) });
    const groupId = await harness.startGroup(101, [101, 102]);
    for (const ticket of [101, 102]) {
      const worker = await harness.spawnHttp(groupId, { role: "worker", ticket });
      expect(worker.status, worker.text).toBe(200);
    }

    await harness.setLiveToml(sameVendorToml(!startedOn));
    await harness.reportDone(groupId, 1, 101);
    expect(harness.roster(groupId).issueNumber).toBe(102);

    const review = await harness.spawnHttp(groupId, { ...REVIEW, ticket: 102 });
    expect(review.status, review.text).toBe(status);
  });

  it("关着时只拿本单的工人比：本单两家审的不标，别的单上有同家工人在跑也不标；真同家的那张照标", async () => {
    const harness = await startVendorSwitchHarness({
      toml: [
        sameVendorToml(false),
        "[roles.worker_complex]",
        'ai_program = "claude_code"',
        'model = "claude-opus-5-5"',
        "",
      ].join("\n"),
    });
    const groupId = await harness.startGroup(101, [101, 102]);
    for (const worker of [{ role: "worker_complex", ticket: 101 }, { role: "worker", ticket: 102 }]) {
      const res = await harness.spawnHttp(groupId, worker);
      expect(res.status, res.text).toBe(200);
    }

    const marks: Record<string, boolean> = {};
    for (const ticket of [101, 102]) {
      const res = await harness.spawnHttp(groupId, { ...REVIEW, ticket });
      expect(res.status, res.text).toBe(200);
      marks[String(ticket)] = harness.latestMember(groupId, "reviewer")?.sameVendorReview === true;
    }
    expect(marks).toEqual({ "101": false, "102": true });
  });

  it("开着时，上一张单做完、人也退场的不再算进下一张：上一张审查用过的那一家，下一张的工人照样能用", async () => {
    const harness = await startVendorSwitchHarness({
      toml: [
        sameVendorToml(true),
        "[roles.worker_complex]",
        'ai_program = "claude_code"',
        'model = "claude-opus-5-5"',
        "",
      ].join("\n"),
    });
    const groupId = await harness.startGroup(101, [101, 102]);
    for (const member of [{ role: "worker_complex" }, REVIEW]) {
      const res = await harness.spawnHttp(groupId, member);
      expect(res.status, res.text).toBe(200);
      const address = harness.latestMember(groupId, member.role)?.address ?? "";
      await harness.core.finish(`m1:${address}`);
    }
    // 撞了同家会自动换到 Claude 备选，所以看实际用了哪个模型。
    const modelOf = async (name: string): Promise<string | undefined> => {
      const res = await harness.spawnHttp(groupId, { role: "worker", name });
      expect(res.status, res.text).toBe(200);
      return harness.latestMember(groupId, "worker")?.model;
    };
    expect(await modelOf("same-ticket"), "同一张单里退场的审查照样算").toMatch(/^claude-/u);

    await harness.reportDone(groupId, 1, 101);
    expect(await modelOf("next-ticket")).toBe("gemini-helium-high");
  });

  it("手上的做空、改了开关再续一张：续的那张用新开关；没做完时只是重排队列，手上这张照旧", async () => {
    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(true) });
    const groupId = await harness.startGroup(101);
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);

    await harness.setLiveToml(sameVendorToml(false));
    expect((await harness.service.setWorkGroupQueue(OWNER, { groupId, issues: [101, 103] })).ok).toBe(true);
    const current = await harness.spawnHttp(groupId, REVIEW);
    expect(current.status, current.text).toBe(400);
    expect((await harness.service.setWorkGroupQueue(OWNER, { groupId, issues: [101] })).ok).toBe(true);

    await harness.reportDone(groupId, 1, 101);
    expect((await harness.service.setWorkGroupQueue(OWNER, { groupId, issues: [102] })).ok).toBe(true);
    expect((await harness.spawnHttp(groupId, { role: "worker", name: "next" })).status).toBe(200);
    const next = await harness.spawnHttp(groupId, REVIEW);
    expect(next.status, next.text).toBe(200);
  });

  it.each([
    { name: "开改成关", startedOn: true, status: 200 },
    { name: "关改成开", startedOn: false, status: 400 },
  ])("起组时没排队列的单张单，做完、改了开关再续一张（$name）：续的那张用新开关", async ({ startedOn, status }) => {
    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(startedOn) });
    const groupId = await harness.startGroup(101);
    expect((await harness.spawnHttp(groupId, { role: "worker" })).status).toBe(200);

    await harness.setLiveToml(sameVendorToml(!startedOn));
    await harness.reportDone(groupId, 1, 101);
    expect((await harness.service.setWorkGroupQueue(OWNER, { groupId, issues: [102] })).ok).toBe(true);
    expect((await harness.spawnHttp(groupId, { role: "worker", name: "next" })).status).toBe(200);
    const review = await harness.spawnHttp(groupId, REVIEW);
    expect(review.status, review.text).toBe(status);
  });

  it("几张叠着干时改了开关：改之前开工的照旧，改之后才开工的用新的，不管谁排在前", async () => {
    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(true) });
    const groupId = await harness.startGroup(101, [101, 102, 103, 104]);
    const startWorker = async (ticket: number): Promise<void> => {
      const res = await harness.spawnHttp(groupId, { role: "worker", ticket });
      expect(res.status, res.text).toBe(200);
    };
    const reviewStatus = async (ticket: number): Promise<number> =>
      (await harness.spawnHttp(groupId, { ...REVIEW, ticket })).status;
    await startWorker(101);
    await startWorker(103);

    await harness.setLiveToml(sameVendorToml(false));
    await harness.reportDone(groupId, 1, 101);
    await startWorker(102);
    await startWorker(104);
    const seen = { "102": await reviewStatus(102), "103": await reviewStatus(103), "104": 0 };
    await harness.reportDone(groupId, 2, 102);
    await harness.reportDone(groupId, 3, 103);
    seen["104"] = await reviewStatus(104);
    expect(seen).toEqual({ "102": 200, "103": 400, "104": 200 });
  });

  it("改了开关以后一直有单叠着、没有空档：新开工的那张照样用新开关", async () => {
    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(true) });
    const groupId = await harness.startGroup(101, [101, 102, 103]);
    for (const ticket of [101, 102]) {
      expect((await harness.spawnHttp(groupId, { role: "worker", ticket })).status).toBe(200);
    }

    await harness.setLiveToml(sameVendorToml(false));
    await harness.reportDone(groupId, 1, 101);
    expect((await harness.spawnHttp(groupId, { role: "worker", ticket: 103 })).status).toBe(200);
    await harness.reportDone(groupId, 2, 102);
    const review = await harness.spawnHttp(groupId, { ...REVIEW, ticket: 103 });
    expect(review.status, review.text).toBe(200);
  });

  it("手上那张没做完，把另一张排到它前面：手上那张照它开工时的开关", async () => {
    const harness = await startVendorSwitchHarness({ toml: sameVendorToml(true) });
    const groupId = await harness.startGroup(101, [101, 102]);
    expect((await harness.spawnHttp(groupId, { role: "worker", ticket: 101 })).status).toBe(200);

    await harness.setLiveToml(sameVendorToml(false));
    expect((await harness.service.setWorkGroupQueue(OWNER, { groupId, issues: [102, 101] })).ok).toBe(true);
    const review = await harness.spawnHttp(groupId, { ...REVIEW, ticket: 101 });
    expect(review.status, review.text).toBe(400);
  });

  // 谁能起人跟谁能解散、改队列一样，看起组那版；用哪个模型才按单算。
  it("带组的负责人角色后来从配置里删掉：他照样能给下一张单起人，起的人用新配置；工人还是不能起人", async () => {
    const leadSmall = '[roles.lead_small]\nextends = "lead"\n';
    const harness = await startVendorSwitchHarness({ toml: `${buildSwitchToml({ workerModel: "gemini-helium-high" })}\n${leadSmall}` });
    const groupId = await harness.startGroup(101, [101, 102]);
    await harness.setLiveToml(buildSwitchToml({ workerModel: "gemini-helium-low" }));

    const { projectId } = harness.roster(groupId);
    const caller = (role: string): Identity =>
      ({ kind: "role", role, machineCode: "m1", projectId, workGroupId: `m1:${groupId}`, issueNumber: 101 });
    const refused = await harness.service.spawnWorkGroup(caller("worker"), { groupId, role: "worker", ticket: 102 });
    expect(refused).toMatchObject({ ok: false, code: "FORBIDDEN" });
    const started = await harness.service.spawnWorkGroup(caller("lead_small"), { groupId, role: "worker", ticket: 102 });
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(harness.latestMember(groupId, "worker")?.model).toBe("gemini-helium-low");
  });
});

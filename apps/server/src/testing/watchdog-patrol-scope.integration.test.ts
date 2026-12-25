// 后台巡检第一步：按设计定稿「哪些 AI 归谁」表逐行验证 + 全局不变式。
// 第一步只做：查、叫醒上级、推手机；不做自动换号重起和自动确认信任框。
// 脚本起的终端（非现任对接）产品一律不动。
import { afterEach, expect, it } from "vitest";
import {
  MIN, NOW, agyAt, bootPatrolRig, claudeAt, hasForbiddenStepOneAction, herdrStatus, liaisonAt,
  pushTexts, scriptedAt, stopWatchdogScenes, waitNextPatrolRound, waitUntil, writeProductRoster,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_QUOTA_BOX, AGY_WORKING, CLAUDE_TRUST, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const STALLED_AT = NOW - 30 * MIN;
const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\n";

it("全局不变式：混合终端组合下，第一步绝不换号重起、不点信任、不自动点确认框，也不碰脚本起的非对接终端", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      // 产品登记组长停在额度框
      agyAt("t-prod-quota", { status_ms: STALLED_AT, labels: { group: "wg-1169-inv001", "orca.role": "lead", "orca.name": "prod-lead" } }),
      // 产品登记组员停在信任框
      claudeAt("t-prod-trust", { parent: "t-prod-quota", created_ms: NOW - 30_000, status_ms: STALLED_AT, labels: { group: "wg-1169-inv001", "orca.role": "worker" } }),
      // 产品登记组员停在确认框
      claudeAt("t-prod-approval", {
        parent: "t-prod-quota",
        status: herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(pnpm test)?" }),
        status_ms: STALLED_AT,
        labels: { group: "wg-1169-inv001", "orca.role": "worker" },
      }),
      // 脚本起的普通终端卡住
      scriptedAt("t-script-stalled", { status_ms: STALLED_AT, labels: { "orca.name": "script-worker" } }),
      // 脚本起的终端的帮手卡住
      claudeAt("t-script-helper", { parent: "t-script-stalled", status_ms: STALLED_AT, labels: { "orca.name": "script-helper" } }),
      // 自己开的 AI 停在额度框
      agyAt("t-owner-quota", { status_ms: STALLED_AT, labels: { "orca.name": "my-agy" } }),
      // 自己开的 AI 停在信任框
      claudeAt("t-owner-trust", { created_ms: NOW - 30_000, status_ms: STALLED_AT, labels: { "orca.name": "my-claude" } }),
    ],
    screens: {
      "t-prod-quota": AGY_QUOTA_BOX,
      "t-prod-trust": CLAUDE_TRUST,
      "t-prod-approval": claudeBashApproval("pnpm test"),
      "t-script-stalled": AGY_WORKING,
      "t-script-helper": AGY_WORKING,
      "t-owner-quota": AGY_QUOTA_BOX,
      "t-owner-trust": CLAUDE_TRUST,
    },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-inv001", "t-prod-quota", [
        { terminalId: "m1:t-prod-trust", address: "t-prod-trust", role: "worker" },
        { terminalId: "m1:t-prod-approval", address: "t-prod-approval", role: "worker" },
      ]);
    },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(2);
  }, "等待自己开的 AI 产生推送");

  for (const address of ["t-prod-quota", "t-prod-trust", "t-prod-approval", "t-script-stalled", "t-script-helper", "t-owner-quota", "t-owner-trust"]) {
    expect(hasForbiddenStepOneAction(rig.actionsOn(address)), `${address} 第一步不得执行 keys/slash/kill/run`).toBe(false);
  }
  expect(rig.sentTo("t-script-stalled"), "脚本起的普通终端不得收到叫醒消息").toEqual([]);
  expect(rig.sentTo("t-script-helper"), "脚本起的帮手不得收到叫醒消息").toEqual([]);
  expect(rig.sentTo("t-owner-quota"), "自己开的 AI 不得往里打字").toEqual([]);
  expect(rig.sentTo("t-owner-trust"), "自己开的 AI 不得往里打字").toEqual([]);
  const text = pushTexts(rig.readPushes());
  expect(text, "脚本起的非对接终端不应推手机").not.toContain("script-worker");
  expect(text, "脚本起的帮手不应推手机").not.toContain("script-helper");
});

it("产品起的：停在额度框或信任框第一步不换号重起、不自动确认，只查/叫醒上级/推手机", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison", { status: herdrStatus("working", "claude-code"), statusMs: NOW - MIN }),
      agyAt("t-lead", { parent: "t-liaison", status_ms: STALLED_AT, labels: { group: "wg-1169-step01", "orca.role": "lead", "orca.name": "lead-a" } }),
      claudeAt("t-worker", { parent: "t-lead", created_ms: NOW - 30_000, status_ms: STALLED_AT, labels: { group: "wg-1169-step01", "orca.role": "worker", "orca.name": "wk-a" } }),
    ],
    screens: { "t-lead": AGY_QUOTA_BOX, "t-worker": CLAUDE_TRUST },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-step01", "t-lead", [
        { terminalId: "m1:t-worker", address: "t-worker", role: "worker" },
      ]);
    },
  });

  await waitUntil(() => {
    expect(rig.sentTo("t-liaison").length + rig.readPushes().length).toBeGreaterThan(0);
  }, "等待产品起的角色触发叫醒或推送");

  expect(hasForbiddenStepOneAction(rig.actionsOn("t-lead")), "第一步不做换号重起").toBe(false);
  expect(hasForbiddenStepOneAction(rig.actionsOn("t-worker")), "第一步不自动确认信任框").toBe(false);
});

it("帮手归属：上级是产品起的→没动静带证据叫醒上级且只叫一次，停在弹框上也叫醒上级", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-lead", { status_ms: NOW - MIN, labels: { group: "wg-1169-hlpr01", "orca.role": "lead", "orca.name": "lead-h" } }),
      claudeAt("t-h-silent", { parent: "t-lead", status_ms: STALLED_AT, labels: { "orca.name": "helper-silent" } }),
      claudeAt("t-h-approval", {
        parent: "t-lead",
        status: herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(rm -rf dist)?" }),
        status_ms: NOW - 5 * MIN,
        labels: { "orca.name": "helper-approval" },
      }),
    ],
    screens: {
      "t-lead": AGY_WORKING,
      "t-h-silent": AGY_WORKING,
      "t-h-approval": claudeBashApproval("rm -rf dist"),
    },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-hlpr01", "t-lead");
    },
  });

  await waitUntil(() => {
    expect(rig.sentTo("t-lead").length).toBeGreaterThanOrEqual(2);
  }, "等待两个帮手都叫醒产品起的上级");

  const leadMessages = rig.sentTo("t-lead");
  expect(leadMessages.some((m) => m.includes("helper-silent")), "静默帮手应叫醒产品上级").toBe(true);
  expect(leadMessages.some((m) => m.includes("helper-approval")), "确认框帮手应叫醒产品上级").toBe(true);
  expect(hasForbiddenStepOneAction(rig.actionsOn("t-h-approval")), "确认框绝不自动点击").toBe(false);
  const countBefore = leadMessages.length;
  rig.advanceMinutes(5);
  await waitNextPatrolRound(rig.server);
  expect(rig.sentTo("t-lead").length, "同一件事多轮巡检不得重复叫醒").toBe(countBefore);
});

it("帮手归属：上级是脚本起的→归脚本巡检，产品不动不推", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      scriptedAt("t-script-parent", { status_ms: NOW - MIN, labels: { "orca.name": "script-parent" } }),
      claudeAt("t-script-child", { parent: "t-script-parent", status_ms: STALLED_AT, labels: { "orca.name": "script-child" } }),
    ],
    screens: { "t-script-parent": AGY_WORKING, "t-script-child": AGY_WORKING },
  });

  await waitNextPatrolRound(rig.server);
  expect(rig.sentTo("t-script-parent")).toEqual([]);
  expect(rig.sentTo("t-script-child")).toEqual([]);
  expect(rig.readPushes()).toEqual([]);
});

it("自己开的 AI：没动静、额度用完只推手机（额度写明是额度），多轮只推一次，不动手", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-self-silent", { status_ms: STALLED_AT, labels: { "orca.name": "solo-silent" } }),
      agyAt("t-self-quota", { status_ms: STALLED_AT, labels: { "orca.name": "solo-quota" } }),
    ],
    screens: { "t-self-silent": AGY_WORKING, "t-self-quota": AGY_QUOTA_BOX },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(2);
  }, "等待自己开的 AI 推送到达");

  const text = pushTexts(rig.readPushes()).toLowerCase();
  expect(text).toContain("solo-silent");
  expect(text).toContain("solo-quota");
  expect(text, "额度用完必须在推送里写明是额度").toMatch(/quota|额度/u);
  expect(hasForbiddenStepOneAction(rig.actionsOn("t-self-quota"))).toBe(false);
  expect(rig.sentTo("t-self-silent")).toEqual([]);
  expect(rig.sentTo("t-self-quota")).toEqual([]);

  const count = rig.readPushes().length;
  await waitNextPatrolRound(rig.server);
  expect(rig.readPushes().length, "连续多轮只推一次").toBe(count);
});

it("自己开的 AI 叫的帮手：没动静卡住推手机，并写明是哪个 AI 的帮手", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-owner-main", { status_ms: NOW - MIN, labels: { "orca.name": "owner-main-ai" } }),
      claudeAt("t-owner-helper", { parent: "t-owner-main", status_ms: STALLED_AT, labels: { "orca.name": "owner-sub-helper" } }),
    ],
    screens: { "t-owner-main": AGY_WORKING, "t-owner-helper": AGY_WORKING },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(1);
  }, "等待自己开的 AI 的帮手推送到达");

  const text = pushTexts(rig.readPushes());
  expect(text).toContain("owner-sub-helper");
  expect(text, "应写明是哪个 AI 的帮手").toContain("owner-main-ai");
  expect(rig.sentTo("t-owner-main"), "自己开的 AI 不得被往里打字").toEqual([]);
});

it("上级全没了（三行）：产品登记的叫对接（找不到对接才推手机）；有脚本记号的不动；都查不到的推手机并写明认不出", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      // 原上级已退出但记录还在（产品登记）
      claudeAt("t-dead-prod-parent", { state: "finished", exit_code: 0, reason: "exited", finished_ms: NOW - 10 * MIN, labels: { group: "wg-1169-orph01", "orca.role": "lead" } }),
      claudeAt("t-orphan-prod", { parent: "t-dead-prod-parent", status_ms: STALLED_AT, labels: { "orca.name": "orphan-prod" } }),
      // 原上级已退出但记录还在（带脚本记号）
      scriptedAt("t-dead-script-parent", { state: "finished", exit_code: 0, reason: "exited", finished_ms: NOW - 10 * MIN, labels: { "orca.name": "dead-script" } }),
      claudeAt("t-orphan-script", { parent: "t-dead-script-parent", status_ms: STALLED_AT, labels: { "orca.name": "orphan-script" } }),
      // 原上级记录已被删掉（查不到）
      claudeAt("t-orphan-unknown", { parent: "t-deleted-parent", status_ms: STALLED_AT, labels: { "orca.name": "orphan-unknown" } }),
    ],
    screens: { "t-orphan-prod": AGY_WORKING, "t-orphan-script": AGY_WORKING, "t-orphan-unknown": AGY_WORKING },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-orph01", "t-dead-prod-parent");
    },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(2);
  }, "等待无对接时的孤儿产品帮手和查不到上级的孤儿推送");

  const text = pushTexts(rig.readPushes());
  expect(text, "找不到对接时，产品孤儿应退回推手机").toContain("orphan-prod");
  expect(text, "查不到原上级的孤儿应推手机").toContain("orphan-unknown");
  expect(text, "脚本记号的原上级所属孤儿不应由产品推送").not.toContain("orphan-script");
  expect(rig.sentTo("t-orphan-script")).toEqual([]);
});

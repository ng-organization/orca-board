import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectIdSchema, parseJson } from "@orca-board/contract";
import type { LeakFinding, LeakScanResult, ScanSourceLine } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { HerdrMachineView, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { inspectAll, verdictOf } from "./watchdog-1168-test-fixture.ts";
import {
  MIN, NOW, agyAt, baseShellAt, bootPatrolRig, claudeAt, hasForbiddenStepOneAction,
  herdrStatus, liaisonAt, postSessionEnd, pushTexts, readPatrolStatus, stopWatchdogScenes, waitNextPatrolRound, waitUntil, writeProductRoster,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_WORKING, LIAISON_ERROR, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const STALLED_AT = NOW - 30 * MIN;
const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\nbackground_wait_minutes = 60\n";
const REMOTE_MACHINE: HerdrMachineView = {
  id: "core-remote-box",
  name: "remote-box",
  target: "remote-box",
  host: "remote-box",
  version: "1",
  state: "connected",
  why: null,
};

const ClaudeHookSettingsSchema = z.object({
  hooks: z.object({
    PermissionRequest: z.array(z.unknown()),
    SessionEnd: z.array(z.object({
      hooks: z.array(z.object({
        command: z.string().min(1),
        timeout: z.number().positive(),
      })).min(1),
    })).min(1),
  }),
});

const HookCredentialSchema = z.object({
  token: z.string().min(1),
});

it("花名册损坏不拖停全机巡检：某份工作组文档读坏时 lastScanAt 仍推进，自己开的 AI 卡住照常推手机", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-solo-stalled", { status_ms: STALLED_AT, labels: { "orca.name": "solo-survives-corrupt-roster" } }),
    ],
    screens: { "t-solo-stalled": AGY_WORKING },
    prepareScene: (scene) => {
      scene.core.base.writeDocDirect("owg-index", { groups: ["wg-1965-broken"] });
      scene.core.base.writeDocDirect("owg-wg-1965-broken", { groupId: "wg-1965-broken", broken: true });
    },
  });

  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("solo-survives-corrupt-roster");
  }, "等待花名册损坏时全机巡检照常推送");

  const status = await readPatrolStatus(rig.server);
  expect(status.lastScanAt).not.toBeNull();
});

it("orca run claude 装配 SessionEnd 收尾钩子，且钩子凭证仅能上报自身终端不可越权上报他人", async () => {
  const runCalls: HerdrRunParams[] = [];
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [claudeAt("t-other", { status_ms: NOW - MIN })],
    onRunTerminal: (params): HerdrTerminal => {
      runCalls.push(params);
      return claudeAt("t-launched", {
        argv: [...params.argv],
        labels: { ...(params.labels ?? {}) },
      });
    },
  });

  const launched = await rig.server.agentLaunchService.launchAgent({
    provider: "claude_code",
    args: [],
    isWorkerRole: false,
  });
  expect(launched.ok).toBe(true);
  const call = runCalls[0];
  const settingsIdx = call?.argv.indexOf("--settings") ?? -1;
  expect(settingsIdx).toBeGreaterThanOrEqual(0);
  const settingsPath = call?.argv[settingsIdx + 1] ?? "";
  const settings = parseJson(readFileSync(settingsPath, "utf8"), ClaudeHookSettingsSchema);
  expect(settings.hooks.SessionEnd.length).toBeGreaterThanOrEqual(1);

  const credPath = call?.env?.["ORCA_HOOK_CREDENTIAL_FILE"] ?? "";
  const cred = parseJson(readFileSync(credPath, "utf8"), HookCredentialSchema);
  expect(await postSessionEnd(rig.server, "m1:t-launched", "prompt_input_exit", cred.token)).toBe(200);
  expect(await postSessionEnd(rig.server, "m1:t-other", "prompt_input_exit", cred.token)).toBe(403);
});

it("巡检、随时查与看板停住三处一致：远端 45 分钟不标停住也不虚构占着 CPU、60 分钟三处同标停住，SessionEnd 与自定义命令同步生效", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    serverToml: '[[agents.known_commands]]\nprovider = "other"\nnames = ["custom-ai"]\n',
    machines: [REMOTE_MACHINE],
    terminals: [
      claudeAt("remote-box/t-remote-wait", {
        status_ms: NOW - 45 * MIN,
        labels: { "orca.name": "remote-wait-ai" },
      }),
      claudeAt("t-hooked-exit", {
        status: null,
        reported: true,
        labels: { "orca.managed": "1", "orca.provider": "claude_code", "orca.name": "hooked-clean-exit" },
      }),
      claudeAt("t-custom-parent", {
        argv: ["custom-ai"],
        status: { state: "working" },
        status_ms: NOW - MIN,
        labels: { "orca.name": "custom-parent-ai" },
      }),
      claudeAt("t-custom-child", {
        parent: "t-custom-parent",
        status_ms: STALLED_AT,
        labels: { "orca.name": "custom-child-helper" },
      }),
    ],
    screens: {
      "remote-box/t-remote-wait": AGY_WORKING,
      "t-custom-parent": AGY_WORKING,
      "t-custom-child": AGY_WORKING,
    },
  });

  expect(await postSessionEnd(rig.server, "m1:t-hooked-exit", "prompt_input_exit")).toBe(200);

  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("custom-child-helper");
  }, "等待自定义 known_commands 的父 AI 叫的帮手卡住推手机");

  expect(pushTexts(rig.readPushes()), "父链必须识别 known_commands 自定义父 AI 并写明是谁的帮手").toContain("custom-parent-ai");

  const stallJudgement = rig.server.serviceParts.boardStallJudgementService;
  if (stallJudgement === undefined) throw new Error("boardStallJudgementService is missing");
  await stallJudgement.runRound();
  const inspectedAt45 = await inspectAll(rig.server);
  expect(verdictOf(inspectedAt45, "remote-box/t-remote-wait").verdict).toBe("healthy");
  expect(verdictOf(inspectedAt45, "t-hooked-exit").verdict).toBe("healthy");
  expect(verdictOf(inspectedAt45, "t-custom-parent").verdict).toBe("healthy");
  expect(verdictOf(inspectedAt45, "t-custom-child").verdict).toBe("stuck");

  const agentsAt45 = rig.server.boardService.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
  const remoteOnBoardAt45 = agentsAt45.find((a) => a.terminalId === "m2:t-remote-wait");
  expect(remoteOnBoardAt45).toBeDefined();
  expect(remoteOnBoardAt45?.anomaly ?? null).toBeNull();
  expect(remoteOnBoardAt45?.waitingOn ?? null, "远端量不到 CPU 时不得在看板上虚构占着 CPU 的 own_background").toBeNull();
  expect(pushTexts(rig.readPushes())).not.toContain("remote-wait-ai");

  rig.advanceMinutes(15);
  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("remote-wait-ai");
  }, "等待远端满 60 分钟后台巡检推手机");

  await stallJudgement.runRound();
  const inspectedAt60 = await inspectAll(rig.server);
  expect(verdictOf(inspectedAt60, "remote-box/t-remote-wait").verdict).toBe("stuck");
  const agentsAt60 = rig.server.boardService.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
  expect(agentsAt60.find((a) => a.terminalId === "m2:t-remote-wait")?.anomaly?.kind).toBe("stalled");
});

it("提醒通道统一：终端名含私人词经隐私过滤脱敏、默认中文推送文案走 i18n，且自己开的 AI 出错不与状态提醒重复推两次", async () => {
  const secretWord = "zz-private-codename-zz";
  let privateConfigPath = "";
  const scanLines = (params: { readonly lines: readonly ScanSourceLine[] }): Promise<LeakScanResult> => {
    const findings: LeakFinding[] = [];
    for (const line of params.lines) {
      if (line.text.includes(secretWord)) {
        findings.push({ category: "private_word", ruleId: "private-word", location: line.location, isPathMatch: false });
      }
    }
    return Promise.resolve(findings.length > 0 ? { kind: "leaks", findings } : { kind: "clean" });
  };

  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-private-stalled", {
        status_ms: STALLED_AT,
        labels: { "orca.name": `agent-${secretWord}` },
      }),
      claudeAt("t-live-err", {
        status: herdrStatus("working", "claude-code"),
        status_ms: NOW - MIN,
        labels: { "orca.name": "single-error-push" },
      }),
    ],
    screens: { "t-private-stalled": AGY_WORKING, "t-live-err": AGY_WORKING },
    prepareScene: (scene, rootDir) => {
      expect(scene.core).toBeDefined();
      privateConfigPath = join(rootDir, "private-gitleaks.toml");
      writeFileSync(privateConfigPath, "", "utf8");
    },
    alerts: {
      privacy: {
        get privateConfigPath(): string { return privateConfigPath; },
        scanLines,
      },
    },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(1);
  }, "等待静默超时推送到达");

  await rig.scene.core.setStatus("t-live-err", herdrStatus("error", "claude-code", { msg: "500 Internal Error" }), NOW);
  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("single-error-push");
  }, "等待出错提醒到达");
  await waitNextPatrolRound(rig.server);

  const allText = pushTexts(rig.readPushes());
  expect(allText, "推送必须走隐私过滤，私人词原文不得出现在手机推送里").not.toContain(secretWord);
  expect(allText, "默认中文环境推送文案应走中文词典而非硬编码英文").not.toContain("silent timeout");
  const errorPushes = rig.readPushes().filter((p) => p.body.includes("single-error-push"));
  expect(errorPushes, "同一出错事件不得被状态提醒与巡检重复推两次").toHaveLength(1);
});

it("决定第 134 条与组长单次叫醒：产品帮手弹框先叫上级且头 4 分钟不推手机、超时才推（登录框直推）；组长卡住不重复叫醒对接且第一步不换号", async () => {
  const proj = ProjectIdSchema.parse("repo:0123456789abcdef");
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison", { projectKey: "orca.project", project: proj, status: herdrStatus("working", "claude-code"), statusMs: NOW - MIN }),
      baseShellAt("t-base"),
      agyAt("t-lead", {
        parent: "t-base",
        status: herdrStatus("error", "agy", { msg: "API Error: 529 Overloaded" }),
        status_ms: NOW - 2 * MIN,
        labels: { group: "wg-1965-lead01", "orca.role": "lead", "orca.project": proj, "orca.name": "lead-api-err" },
      }),
      claudeAt("t-helper-perm", {
        parent: "t-lead",
        status: herdrStatus("working", "claude-code"),
        status_ms: NOW - MIN,
        labels: { "orca.name": "helper-perm-134" },
      }),
      claudeAt("t-helper-login", {
        parent: "t-lead",
        status: herdrStatus("working", "claude-code"),
        status_ms: NOW - MIN,
        labels: { "orca.name": "helper-login-134" },
      }),
    ],
    screens: {
      "t-liaison": AGY_WORKING,
      "t-lead": LIAISON_ERROR,
      "t-helper-perm": claudeBashApproval("pnpm build"),
      "t-helper-login": AGY_WORKING,
    },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1965-lead01", "t-lead");
    },
  });

  await waitUntil(() => {
    expect(rig.sentTo("t-liaison").length).toBeGreaterThanOrEqual(1);
  }, "等待组长出错叫醒对接");
  await waitNextPatrolRound(rig.server);

  expect(rig.sentTo("t-liaison"), "同一组长事件只叫醒对接一次，不得与旧 supervisor 重复发两条且不得发换号失败").toHaveLength(1);
  expect(rig.sentTo("t-liaison")[0]).not.toContain("quota_relaunch");
  expect(hasForbiddenStepOneAction(rig.actionsOn("t-lead"))).toBe(false);

  await rig.scene.core.setStatus(
    "t-helper-perm",
    herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(pnpm build)?" }),
    rig.scene.core.clock.nowMs,
  );
  await rig.scene.core.setStatus(
    "t-helper-login",
    herdrStatus("blocked", "claude-code", { kind: "auth", msg: "Login required" }),
    rig.scene.core.clock.nowMs,
  );

  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("helper-login-134");
    expect(rig.sentTo("t-lead").some((m) => m.includes("helper-perm-134"))).toBe(true);
  }, "等待登录框直接推手机、权限框先叫醒上级");

  rig.advanceMinutes(4);
  await waitNextPatrolRound(rig.server);
  expect(pushTexts(rig.readPushes()), "决定第 134 条：上级未满 5 分钟时限前权限框不得推手机").not.toContain("helper-perm-134");

  rig.advanceMinutes(2);
  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("helper-perm-134");
  }, "决定第 134 条：上级满 5 分钟未处理掉权限框后推手机一次");
});

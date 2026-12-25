import { afterEach, describe, expect, it } from "vitest";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import { stagedAssets, tokenStatus } from "./work-group-spawn-test-fixture.ts";
import {
  bootRelaunch,
  expectRemoved,
  expectRevoked,
  failToRelaunch,
  relaunchLead,
  runAsLead,
  startLaunchedLead,
} from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";
import {
  boardAgentStatus,
  createRecoveryRig,
  credentialHttpStatus,
  execRoleOrcaReport,
  hookQuestionHttpStatus,
  hookStagedFilesState,
  launchHookClaudeAgent,
  launchRoleForTest,
  roleStagedFilesState,
  waitForHookCleanedUp,
  waitForRoleCleanedUp,
  type LiveHerdrState,
  type RecoverableRoleKind,
} from "./agent-credential-error-recovery-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

const LIVE_ERROR_SEQUENCES: readonly {
  readonly label: string;
  readonly states: readonly LiveHerdrState[];
}[] = [
  { label: "一次报错后直接回到空闲", states: ["error", "idle"] },
  { label: "处理中与报错交替两次后回到空闲", states: ["working", "error", "working", "error", "idle"] },
  { label: "等你、报错、完成一轮再回到空闲", states: ["blocked", "error", "done", "idle"] },
];

const ROLES: readonly { readonly role: RecoverableRoleKind; readonly label: string }[] = [
  { role: "dispatcher", label: "调度" },
  { role: "lead", label: "负责人" },
  { role: "worker", label: "工人" },
];

describe("不变量：只要终端还活着，无论中途经历多少次 error 与其他状态切换，起它时发的凭证和暂存文件始终可用；一旦终端真正结束或被移除，凭证立即作废、暂存文件一并清掉", () => {
  it.each(LIVE_ERROR_SEQUENCES)("存活状态序列（$label）全程不作废凭证、不删暂存文件，直到终端真正结束才一并回收", async ({ states }) => {
    const rig = await createRecoveryRig();
    const dispatcher = await launchRoleForTest(rig, "dispatcher");
    const hookAgent = await launchHookClaudeAgent(rig, false);

    for (const state of states) {
      await rig.recovery.transitionStatus(dispatcher.address, state);
      await rig.recovery.transitionStatus(hookAgent.address, state);

      expect(roleStagedFilesState(rig, dispatcher).missingFiles, `状态=${state} 时调度暂存文件应全在`).toEqual([]);
      expect(await credentialHttpStatus(rig.server, dispatcher.token), `状态=${state} 时调度凭证应有效`).toBe(200);

      expect(hookStagedFilesState(hookAgent).missingFiles, `状态=${state} 时钩子暂存文件应全在`).toEqual([]);
      expect(await hookQuestionHttpStatus(rig.server, hookAgent.token), `状态=${state} 时钩子凭证应有效`).toBe(200);
    }

    const report = await execRoleOrcaReport(rig, dispatcher, `invariant-${String(states.length)}`);
    expect(report.code, report.output).toBe(0);
    expect(report.inboxHasLink).toBe(true);

    await rig.recovery.finishNormally(dispatcher.address);
    await rig.recovery.finishNormally(hookAgent.address);
    await waitForRoleCleanedUp(rig, dispatcher);
    await waitForHookCleanedUp(rig, hookAgent);
  });
});

describe("单个例子：终端还活着的角色出过一次错又回到空闲，原凭证、暂存文件与 orca 命令照常可用", () => {
  it.each(ROLES)("$label（$role）：起出来 → 状态变 error → 回到空闲，暂存文件仍在，原凭证调接口与跑 orca 仍成功", async ({ role, label }) => {
    const rig = await createRecoveryRig();
    const handle = await launchRoleForTest(rig, role);

    expect(await boardAgentStatus(rig.server, handle.agentId)).toBe("idle");
    expect(roleStagedFilesState(rig, handle).missingFiles).toEqual([]);
    expect(await credentialHttpStatus(rig.server, handle.token)).toBe(200);

    await rig.recovery.transitionStatus(handle.address, "error");
    expect(await boardAgentStatus(rig.server, handle.agentId), `${label}应已进入 error 状态`).toBe("error");

    await rig.recovery.transitionStatus(handle.address, "idle");
    expect(await boardAgentStatus(rig.server, handle.agentId), `${label}应已回到 idle 状态`).toBe("idle");

    expect(
      roleStagedFilesState(rig, handle).missingFiles,
      `${label}终端里跑着的程序还指着这些暂存文件，不应在 error 时删掉`,
    ).toEqual([]);
    expect(
      await credentialHttpStatus(rig.server, handle.token),
      `${label}缓过来以后，起它时发的那份凭证调接口应仍然返回 200`,
    ).toBe(200);

    const report = await execRoleOrcaReport(rig, handle, `recovered-${role}`);
    expect(report.code, `${label}的 orca 命令应照常成功：${report.output}`).toBe(0);
    expect(report.inboxHasLink, `${label}经 orca 上报的条目应落进收件箱`).toBe(true);
  });

  it("带权限钩子的 claude_code 终端（agents.launch）：状态变 error 又回到空闲后，暂存的钩子文件仍在且钩子凭证照常可用", async () => {
    const rig = await createRecoveryRig();
    const hookAgent = await launchHookClaudeAgent(rig, true);

    expect(await boardAgentStatus(rig.server, hookAgent.agentId)).toBe("idle");
    expect(hookStagedFilesState(hookAgent)).toEqual({ missingFiles: [], dirExists: true });
    expect(await hookQuestionHttpStatus(rig.server, hookAgent.token)).toBe(200);

    await rig.recovery.transitionStatus(hookAgent.address, "error");
    expect(await boardAgentStatus(rig.server, hookAgent.agentId)).toBe("error");

    await rig.recovery.transitionStatus(hookAgent.address, "idle");
    expect(await boardAgentStatus(rig.server, hookAgent.agentId)).toBe("idle");

    expect(
      hookStagedFilesState(hookAgent),
      "终端里跑着的 claude 进程还指着 --settings 与 ORCA_HOOK_CREDENTIAL_FILE，暂存钩子文件必须还在",
    ).toEqual({ missingFiles: [], dirExists: true });
    expect(
      await hookQuestionHttpStatus(rig.server, hookAgent.token),
      "缓过来以后用原钩子凭证登记审批问题应仍然成功",
    ).toBe(200);
  });
});

describe("终端真正结束或角色被移除：凭证作废、暂存文件清掉（含曾经出过错的角色）", () => {
  it("正常结束（finished，退出码 0）：调度、负责人、工人和钩子终端的凭证全部作废、暂存目录清掉", async () => {
    const rig = await createRecoveryRig();
    const dispatcher = await launchRoleForTest(rig, "dispatcher");
    const lead = await launchRoleForTest(rig, "lead");
    const worker = await launchRoleForTest(rig, "worker", lead.inboxGroupId);
    const hookAgent = await launchHookClaudeAgent(rig, false);

    for (const handle of [dispatcher, lead, worker]) {
      await rig.recovery.finishNormally(handle.address);
      await waitForRoleCleanedUp(rig, handle);
      expect(await credentialHttpStatus(rig.server, handle.token)).toBe(401);
      expect(roleStagedFilesState(rig, handle).remainingUnderDir).toEqual([]);
    }
    await rig.recovery.finishNormally(hookAgent.address);
    await waitForHookCleanedUp(rig, hookAgent);
    expect(await credentialHttpStatus(rig.server, hookAgent.token)).toBe(401);
    expect(hookStagedFilesState(hookAgent).dirExists).toBe(false);
  });

  it("崩溃结束（finished，非零退出码 1，看板保留出错记录）：终端已死，凭证照旧作废、暂存文件清掉", async () => {
    const rig = await createRecoveryRig();
    const worker = await launchRoleForTest(rig, "worker");
    const hookAgent = await launchHookClaudeAgent(rig, false);

    await rig.recovery.crashWithExitCode(worker.address, 1);
    await rig.recovery.crashWithExitCode(hookAgent.address, 1);

    expect(await boardAgentStatus(rig.server, hookAgent.agentId)).toBe("error");
    await waitForRoleCleanedUp(rig, worker);
    await waitForHookCleanedUp(rig, hookAgent);
    expect(await credentialHttpStatus(rig.server, worker.token)).toBe(401);
    expect(await credentialHttpStatus(rig.server, hookAgent.token)).toBe(401);
  });

  it("角色移除（removed）：调度、负责人、工人和钩子终端的凭证全部作废、暂存目录清掉", async () => {
    const rig = await createRecoveryRig();
    const dispatcher = await launchRoleForTest(rig, "dispatcher");
    const lead = await launchRoleForTest(rig, "lead");
    const worker = await launchRoleForTest(rig, "worker", lead.inboxGroupId);
    const hookAgent = await launchHookClaudeAgent(rig, false);

    for (const handle of [dispatcher, lead, worker]) {
      await rig.recovery.removeTerminal(handle.address);
      await waitForRoleCleanedUp(rig, handle);
      expect(await credentialHttpStatus(rig.server, handle.token)).toBe(401);
      expect(roleStagedFilesState(rig, handle).remainingUnderDir).toEqual([]);
    }
    await rig.recovery.removeTerminal(hookAgent.address);
    await waitForHookCleanedUp(rig, hookAgent);
    expect(await credentialHttpStatus(rig.server, hookAgent.token)).toBe(401);
    expect(hookStagedFilesState(hookAgent).dirExists).toBe(false);
  });

  it("出过错又回到空闲的角色与钩子终端，后来终端真正结束了，同样作废凭证并清掉暂存文件", async () => {
    const rig = await createRecoveryRig();
    const dispatcher = await launchRoleForTest(rig, "dispatcher");
    const lead = await launchRoleForTest(rig, "lead");
    const worker = await launchRoleForTest(rig, "worker", lead.inboxGroupId);
    const hookAgent = await launchHookClaudeAgent(rig, true);

    for (const handle of [dispatcher, lead, worker]) {
      await rig.recovery.transitionStatus(handle.address, "error");
      await rig.recovery.transitionStatus(handle.address, "idle");
      await rig.recovery.finishNormally(handle.address);
      await waitForRoleCleanedUp(rig, handle);
      expect(await credentialHttpStatus(rig.server, handle.token)).toBe(401);
      expect(roleStagedFilesState(rig, handle).remainingUnderDir).toEqual([]);
    }

    await rig.recovery.transitionStatus(hookAgent.address, "error");
    await rig.recovery.transitionStatus(hookAgent.address, "idle");
    await rig.recovery.finishNormally(hookAgent.address);
    await waitForHookCleanedUp(rig, hookAgent);
    expect(await credentialHttpStatus(rig.server, hookAgent.token)).toBe(401);
    expect(hookStagedFilesState(hookAgent).dirExists).toBe(false);
  });
});

describe("换号重起与后台重启对账：凭证和暂存文件的去留与现有设计一致", () => {
  it("换号重起成功：被停掉的原负责人凭证作废、旧目录删掉；接替的新负责人拿到独立有效凭证与新目录，orca 可用", async () => {
    const rig = await bootRelaunch();
    const { lead } = await startLaunchedLead(rig);
    const oldAssets = stagedAssets(rig.h, lead);
    expect(await tokenStatus(rig.server, oldAssets.token)).toBe(200);

    const replacement = await relaunchLead(rig, lead.address);
    await expectRevoked(rig.server, oldAssets.token, "old lead credential");
    await expectRemoved(rig, oldAssets.dir, "old lead directory");

    const freshAssets = stagedAssets(rig.h, replacement);
    expect(freshAssets.token).not.toBe(oldAssets.token);
    expect(await tokenStatus(rig.server, freshAssets.token)).toBe(200);
    const cliRes = await runAsLead(rig, replacement, [
      "work-group",
      "report",
      "done",
      "--summary",
      "Replacement lead active",
      "--link",
      `${rig.server.baseUrl}/evidence/relaunch`,
      "--evidence",
      "checks green",
    ]);
    expect(cliRes.code, cliRes.output).toBe(0);
  });

  it("换号重起半途失败回滚：放弃的新负责人凭证作废、目录清掉；仍活着的原负责人凭证与目录完好可用", async () => {
    const rig = await bootRelaunch();
    const { lead } = await startLaunchedLead(rig);
    const originalAssets = stagedAssets(rig.h, lead);
    const watchIssued = rig.core.watchCredentials();
    rig.core.failSendsToNew = true;

    await failToRelaunch(rig, lead.address);
    expect(watchIssued().length).toBeGreaterThan(0);
    for (const abandoned of watchIssued()) {
      await expectRevoked(rig.server, abandoned.token, "abandoned replacement credential");
      await expectRemoved(rig, abandoned.dir, "abandoned replacement directory");
    }

    expect(await tokenStatus(rig.server, originalAssets.token)).toBe(200);
    expect(rig.h.spawn.leftovers("m1", originalAssets.dir).length).toBeGreaterThan(0);
  });

  it("后台重启对账：一直活着的终端保留原凭证与暂存文件；停机期间退出的终端在重启对账后作废凭证并清掉目录", async () => {
    const rig = await createRecoveryRig();
    const lead = await launchRoleForTest(rig, "lead");
    const liveWorker = await launchRoleForTest(rig, "worker", lead.inboxGroupId);
    const exitedWorker = await launchRoleForTest(rig, "worker", lead.inboxGroupId);
    const liveHook = await launchHookClaudeAgent(rig, false);
    const exitedHook = await launchHookClaudeAgent(rig, false);

    await rig.server.stop();
    rig.recovery.detach();
    await rig.recovery.finishNormally(exitedWorker.address);
    await rig.recovery.finishNormally(exitedHook.address);

    await rig.restartBackend();

    await waitForRoleCleanedUp(rig, exitedWorker);
    await waitForHookCleanedUp(rig, exitedHook);

    expect(await credentialHttpStatus(rig.server, liveWorker.token)).toBe(200);
    expect(roleStagedFilesState(rig, liveWorker).missingFiles).toEqual([]);
    const liveWorkerReport = await execRoleOrcaReport(rig, liveWorker, "after-restart");
    expect(liveWorkerReport.code, liveWorkerReport.output).toBe(0);
    expect(liveWorkerReport.inboxHasLink).toBe(true);

    expect(await hookQuestionHttpStatus(rig.server, liveHook.token)).toBe(200);
    expect(hookStagedFilesState(liveHook)).toEqual({ missingFiles: [], dirExists: true });
  });
});

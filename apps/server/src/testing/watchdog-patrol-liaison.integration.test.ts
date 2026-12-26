// 后台巡检第一步：现任对接卡住推手机（含换人过渡、认不出与分不清、第 141 条后台命令 20 分钟）、
// 开机无工作组也巡检、父链跳过 bash 底座、去重与恢复后重叫、重启不漏推、SessionEnd 区分退出原因。
import { afterEach, expect, it } from "vitest";
import {
  MIN, NOW, PROJECT_ID, agyAt, baseShellAt, bootPatrolRig, claudeAt, hasForbiddenStepOneAction,
  herdrStatus, liaisonAt, postSessionEnd, pushTexts, readPatrolStatus, stopWatchdogScenes, waitNextPatrolRound, waitUntil, writeProductRoster,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_WORKING, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const STALLED_AT = NOW - 30 * MIN;
const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\nbackground_wait_minutes = 60\n";

it("开机无任何工作组也自动开启巡检，watchdog.status 报在跑且有最近一轮时间", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [claudeAt("t-solo", { status_ms: NOW - MIN })],
  });

  await waitUntil(() => {
    expect(rig.scene.core.clock.nowMs).toBeGreaterThan(0);
  }, "等待首轮巡检触发");

  const status = await readPatrolStatus(rig.server);
  expect(status.running).toBe(true);
  expect(status.lastScanAt).not.toBeNull();
});

it("现任对接识别：支持 project 和 orca.project 两种标签，转话终端不带对接标签不算对接", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison-script", { projectKey: "project", project: "alpha", scripted: true, statusMs: STALLED_AT }),
      claudeAt("t-relay", { status_ms: STALLED_AT, labels: { "orca.role": "relay", project: "alpha", "orca.name": "relay-only" } }),
    ],
    screens: { "t-liaison-script": AGY_WORKING, "t-relay": AGY_WORKING },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(1);
  }, "等待脚本起的现任对接卡住推手机");

  const text = pushTexts(rig.readPushes());
  expect(text).toContain("liaison-t-liaison-script");
  expect(rig.sentTo("t-liaison-script"), "脚本起的对接只推手机，不往里发话").toEqual([]);
  expect(hasForbiddenStepOneAction(rig.actionsOn("t-liaison-script"))).toBe(false);
});

it("换人那一刻认谁：新对接带 orca.replaces 指向仍活着的旧对接时认旧的；旧的改成 liaison-old 后认新的", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-old", { projectKey: "project", project: "swap-proj", scripted: true, statusMs: STALLED_AT }),
      liaisonAt("t-new", { projectKey: "project", project: "swap-proj", scripted: true, replaces: "t-old", statusMs: STALLED_AT }),
    ],
    screens: { "t-old": AGY_WORKING, "t-new": AGY_WORKING },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(1);
  }, "等待交接期间旧对接推送");

  const beforeSwap = pushTexts(rig.readPushes());
  expect(beforeSwap).toContain("liaison-t-old");
  expect(beforeSwap, "新对接尚未接手前不得被当成现任").not.toContain("liaison-t-new");

  // 接手：旧的改成 liaison-old
  await rig.scene.core.setLabels("t-old", { "orca.role": "liaison-old" });
  await waitUntil(() => {
    expect(pushTexts(rig.readPushes())).toContain("liaison-t-new");
  }, "等待接手后新对接被识别为现任");
});

it("同一项目分不清哪个是现任对接时都盯着推送，并在推送里写明分不清", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-amb-1", { projectKey: "project", project: "dup-proj", scripted: true, statusMs: STALLED_AT }),
      liaisonAt("t-amb-2", { projectKey: "project", project: "dup-proj", scripted: true, statusMs: STALLED_AT }),
    ],
    screens: { "t-amb-1": AGY_WORKING, "t-amb-2": AGY_WORKING },
  });

  await waitUntil(() => {
    expect(rig.readPushes().length).toBeGreaterThanOrEqual(2);
  }, "等待分不清的对接都推手机");

  const text = pushTexts(rig.readPushes()).toLowerCase();
  expect(text).toContain("liaison-t-amb-1");
  expect(text).toContain("liaison-t-amb-2");
  expect(text, "分不清时推送必须写明").toMatch(/ambiguous|unclear|分不清|多个/u);
});

it("第 141 条：对接卡在自己的后台命令上，19 分钟不推、满 20 分钟推一次，再查不推第二次", async () => {
  const parkedScreen = [
    "● Worked for 1m 2s · done 10:00 · 1 shell still running",
    "─".repeat(40),
    "❯ ",
    "─".repeat(40),
  ].join("\n");
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison-bg", {
        projectKey: "orca.project",
        project: "bg-proj",
        status: herdrStatus("done", "claude-code"),
        statusMs: NOW - 61 * MIN,
      }),
    ],
    screens: { "t-liaison-bg": parkedScreen },
  });

  await waitUntil(() => {
    expect(rig.sentTo("t-liaison-bg").length).toBeGreaterThanOrEqual(1);
  }, "等待满一小时先叫醒对接自己");

  rig.advanceMinutes(19);
  await waitNextPatrolRound(rig.server);
  expect(rig.readPushes().length, "叫醒后 19 分钟无新输出不得推手机").toBe(0);

  rig.advanceMinutes(1);
  await waitUntil(() => {
    expect(rig.readPushes().length).toBe(1);
  }, "等待满 20 分钟推手机一次");

  rig.advanceMinutes(30);
  await waitNextPatrolRound(rig.server);
  expect(rig.readPushes().length, "同一事件再查多少次也不推第二次").toBe(1);
});

it("父链只认 AI、跳过只跑 bash 的底座：负责人停在确认框上→叫醒对接，底座一个字都没收到", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison", { project: PROJECT_ID, status: herdrStatus("working", "claude-code"), statusMs: NOW - MIN }),
      baseShellAt("t-base"),
      claudeAt("t-lead", {
        parent: "t-base",
        status: herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(git push)?" }),
        status_ms: NOW - 2 * MIN,
        labels: { group: "wg-1169-base01", "orca.role": "lead", "orca.name": "lead-on-base" },
      }),
    ],
    screens: { "t-liaison": AGY_WORKING, "t-lead": claudeBashApproval("git push") },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-base01", "t-lead");
    },
  });

  await waitUntil(() => {
    expect(rig.sentTo("t-liaison").length).toBeGreaterThanOrEqual(1);
  }, "等待负责人确认框叫醒对接");

  expect(rig.sentTo("t-base"), "只跑 bash 的底座不得收到任何文字").toEqual([]);
  expect(hasForbiddenStepOneAction(rig.actionsOn("t-lead")), "确认框绝不自动点").toBe(false);
});

it("后台重启后不漏：负责人退出未推到对接时重启同一数据目录，下一轮巡检必须补推", async () => {
  const first = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-lead-dead", { state: "finished", exit_code: 1, reason: "exited", finished_ms: NOW - 5 * MIN, labels: { group: "wg-1169-rstrt1", "orca.role": "lead" } }),
    ],
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-rstrt1", "t-lead-dead");
    },
  });
  await first.stop();

  const second = await bootPatrolRig({
    root: first.root,
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison-after", { status: herdrStatus("working", "claude-code"), statusMs: NOW - MIN }),
      claudeAt("t-lead-dead", { state: "finished", exit_code: 1, reason: "exited", finished_ms: NOW - 5 * MIN, labels: { group: "wg-1169-rstrt1", "orca.role": "lead" } }),
    ],
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1169-rstrt1", "t-lead-dead");
    },
  });

  await waitUntil(() => {
    expect(second.sentTo("t-liaison-after").length + second.readPushes().length).toBeGreaterThan(0);
  }, "等待后台重启后补推负责人退出提醒");
});

it("SessionEnd 区分自己关掉和意外退出：装钩子的 Claude 按收尾原因区分（含退回交互式 shell），未装钩子的 AI 与 agy 不误推意外退出", async () => {
  const hookedLabels = (name: string): Record<string, string> => ({
    "orca.managed": "1",
    "orca.provider": "claude_code",
    "orca.name": name,
  });
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-exit-prompt", { status: null, reported: true, labels: hookedLabels("exit-prompt") }),
      claudeAt("t-exit-logout", { status: null, reported: true, labels: hookedLabels("exit-logout") }),
      claudeAt("t-exit-clear", { status: null, reported: true, labels: hookedLabels("exit-clear") }),
      claudeAt("t-exit-resume", { status: null, reported: true, labels: hookedLabels("exit-resume") }),
      claudeAt("t-exit-crash", { status: null, reported: true, labels: hookedLabels("exit-crash") }),
      claudeAt("t-shell-crash", {
        argv: ["zsh"],
        status: herdrStatus("working", "claude-code"),
        reported: true,
        labels: { "orca.managed": "1", "orca.name": "shell-crash" },
      }),
      agyAt("t-unhooked-agy", { status: null, reported: false, labels: { "orca.name": "unhooked-agy" } }),
      claudeAt("t-unhooked-claude", { status: null, reported: false, labels: { "orca.name": "unhooked-claude" } }),
    ],
  });

  expect(await postSessionEnd(rig.server, "m1:t-exit-prompt", "prompt_input_exit")).toBe(200);
  expect(await postSessionEnd(rig.server, "m1:t-exit-logout", "logout")).toBe(200);
  expect(await postSessionEnd(rig.server, "m1:t-exit-clear", "clear")).toBe(200);
  expect(await postSessionEnd(rig.server, "m1:t-exit-resume", "resume")).toBe(200);
  await rig.clearStatus("t-shell-crash", { pid: 201, name: "zsh", argv: ["-zsh"], cwd: "/work/repo" });

  await waitUntil(() => {
    const pushed = pushTexts(rig.readPushes());
    expect(pushed).toContain("exit-crash");
    expect(pushed).toContain("shell-crash");
  }, "等待装钩子且无收尾的意外退出推手机一次");

  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);

  const text = pushTexts(rig.readPushes());
  expect(text).not.toContain("exit-prompt");
  expect(text).not.toContain("exit-logout");
  expect(text).not.toContain("exit-clear");
  expect(text).not.toContain("exit-resume");
  expect(text, "未装钩子的 agy 存活终端不得误判为意外退出").not.toContain("unhooked-agy");
  expect(text, "未装看板钩子的 claude 存活终端不得误判为意外退出").not.toContain("unhooked-claude");
});

// 验收测试：#1168 标准 2 的「直接卡住」部分（error、意外退出、提示框，不按组 / 角色过滤，每条都带完整证据）、
// 编排配置读时校验（[limits] stall_minutes），以及 watchdog.status / watchdog.inspect 报出的阈值。
// 黑盒：真后台 + 假 herdr-core（终端状态、父子关系、标签、屏幕尾部由测试给），只经统一契约 watchdog.status / inspect（HTTP）读结果；
// 配置加载走 @orca-board/host-runtime 的公开入口 loadOrchestrationConfig。接口与字段约定见 watchdog-1168-test-fixture.ts 文件头。
// 场景里的角色：t1 不在任何工作组里的独立终端；t2 组长（labels group + orca.role=lead）；t3 组长派的工人；
// t4 旁活（group=side、orca.side=1、orca.role=reviewer）；t5 对接（orca.role=liaison）。
import { OrchestrationConfigError, loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  MIN, NOW, agyAt, bootWatchdog, brief, callWatchdog, claudeAt, herdrStatus, inspectAll, okText, parseStatus, stopWatchdogScenes,
  verdictOf, type Verdict,
} from "./watchdog-1168-test-fixture.ts";
import { AGY_CRASH, AGY_WORKING, CLAUDE_API_ERROR, LIAISON_ERROR, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const GROUP = "wg-1168-roles";

function rolesScene() {
  return {
    terminals: [
      claudeAt("t1", { status: herdrStatus("error", "claude-code", { msg: "API Error: 500 Internal server error" }) }),
      agyAt("t2", { parent: "t5", labels: { group: GROUP, "orca.role": "lead", "orca.name": "lead-1168" } }),
      agyAt("t3", {
        parent: "t2", labels: { group: GROUP, "orca.role": "worker", "orca.name": "wk-1168" },
        state: "finished", exit_code: 1, reason: "exited", finished_ms: NOW - 3 * MIN, status_ms: NOW - 4 * MIN,
      }),
      claudeAt("t4", {
        parent: "t5", labels: { group: "side", "orca.side": "1", "orca.role": "reviewer", "orca.name": "side-review" },
        status: herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(pnpm check)?" }),
      }),
      claudeAt("t5", { labels: { "orca.role": "liaison", "orca.name": "liaison-desk" }, status: herdrStatus("error", "claude-code", { msg: "API Error: 529 Overloaded" }) }),
    ],
    screens: { t1: CLAUDE_API_ERROR, t2: AGY_WORKING, t3: AGY_CRASH, t4: claudeBashApproval("pnpm check"), t5: LIAISON_ERROR },
  };
}

/** 最后一行非空屏幕文字。 */
const lastLine = (text: string): string => text.split("\n").filter((line) => line.trim().length > 0).at(-1) ?? "";

function expectFullEvidence(v: Verdict, screen: string): void {
  const label = `${v.address} 的证据`;
  expect(v.evidence.screenTailLines.join("\n"), `${label}：屏幕最后几行`).toContain(lastLine(screen).trim());
  expect(Number.isFinite(v.evidence.silentMinutes), `${label}：静默分钟数`).toBe(true);
  expect(typeof v.evidence.cpuActive, `${label}：CPU 是否活跃`).toBe("boolean");
  expect(v.evidence.cpuSummary.length, `${label}：CPU 摘要`).toBeGreaterThan(0);
  expect(v.evidence.waitingOn === null || typeof v.evidence.waitingOn.kind === "string", `${label}：在等什么`).toBe(true);
}

it("#1168 标准2：独立终端 error、工人意外退出（finished、退出码 1）、旁活停在确认框、对接 error 都直接判 stuck，正常干活的组长判 healthy；每条都带完整证据", async () => {
  const scene = rolesScene();
  const { server } = await bootWatchdog(scene);
  const out = await inspectAll(server);
  expect(out.scannedAt, "scannedAt 用后台时钟").toBe(new Date(NOW).toISOString());
  expect(out.terminals.map((t) => t.address).sort(), "不按组 / 角色过滤：herdr 列出的每个 AI 终端都有一条").toEqual(["t1", "t2", "t3", "t4", "t5"]);
  const facts = Object.fromEntries(["t1", "t2", "t3", "t4", "t5"].map((a) => {
    const v = verdictOf(out, a);
    return [a, { role: v.role, verdict: v.verdict, reasonKind: v.reasonKind }];
  }));
  expect(facts).toEqual({
    t1: { role: null, verdict: "stuck", reasonKind: "terminal_error" },
    t2: { role: "lead", verdict: "healthy", reasonKind: null },
    t3: { role: "worker", verdict: "stuck", reasonKind: "unexpected_exit" },
    t4: { role: "reviewer", verdict: "stuck", reasonKind: "approval_prompt" },
    t5: { role: "liaison", verdict: "stuck", reasonKind: "terminal_error" },
  });
  for (const address of ["t1", "t3", "t4", "t5"] as const) expectFullEvidence(verdictOf(out, address), scene.screens[address]);
});

it("#1168 标准2：卡住后的处理——有父终端的工人 / 旁活叫醒父终端（escalate_parent），对接卡住推交办人（push_owner），健康的不处理（none）", async () => {
  const { server } = await bootWatchdog(rolesScene());
  const out = await inspectAll(server);
  expect(verdictOf(out, "t3").actionKind, "工人意外退出").toBe("escalate_parent");
  expect(verdictOf(out, "t4").actionKind, "旁活停在确认框").toBe("escalate_parent");
  expect(verdictOf(out, "t5").actionKind, "对接 error").toBe("push_owner");
  expect(brief(verdictOf(out, "t2")), "组长正常干活").toEqual({ verdict: "healthy", reasonKind: null, actionKind: "none" });
});

it("#1168 配置：默认 [limits] stall_minutes 为 20；watchdog.status 与 watchdog.inspect 都报出 stallMinutes = 20", async () => {
  expect((await loadOrchestrationConfig()).limits.stallMinutes).toBe(20);
  const { server } = await bootWatchdog({ terminals: [agyAt("t1")] });
  const statusOut = parseStatus(okText(await callWatchdog(server, "status"), "watchdog.status"));
  expect(statusOut.stallMinutes).toBe(20);
  expect((await inspectAll(server)).stallMinutes).toBe(20);
});

it("#1168 配置：本机覆写 stall_minutes = 45 时 watchdog.status 与 watchdog.inspect 都按 45 报", async () => {
  const { server } = await bootWatchdog({ terminals: [agyAt("t1")], toml: "[limits]\nstall_minutes = 45" });
  const statusOut = parseStatus(okText(await callWatchdog(server, "status"), "watchdog.status"));
  expect(statusOut.stallMinutes).toBe(45);
  expect((await inspectAll(server)).stallMinutes).toBe(45);
});

it.each(["0", "-1", "1.5"])("#1168 配置：本机覆写 stall_minutes = %s 在加载时直接拒绝，并指出 limits.stall_minutes", async (bad) => {
  let caught: unknown = null;
  try {
    await loadOrchestrationConfig({ localOverrideToml: `[limits]\nstall_minutes = ${bad}\n`, localOverridePath: "/srv/orca/orchestration.toml" });
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OrchestrationConfigError);
  const issues = caught instanceof OrchestrationConfigError ? caught.issues : [];
  expect(issues[0]?.path).toBe("limits.stall_minutes");
});

it("#1168 配置：ORCA_HOME 的编排表写 stall_minutes = 0 时后台拒绝启动，报错指出 stall_minutes", async () => {
  await expect(bootWatchdog({ terminals: [agyAt("t1")], toml: "[limits]\nstall_minutes = 0" })).rejects.toThrow(/stall_minutes/u);
});

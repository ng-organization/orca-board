// 验收测试：#1168 标准 1（提示框规则表覆盖 agy / claude / 通用回退、换号停机排除）与标准 2 的「额度框、信任框、
// 权限确认框直接判卡住且带证据」。黑盒：真后台 + 假 herdr-core（终端状态与屏幕尾部由测试给），
// 只经统一契约 watchdog.inspect（HTTP）读判定，接口与字段约定见 watchdog-1168-test-fixture.ts 文件头。
// 规则照 #1168 正文与 12-22 评论「规则表防误杀补充要点」：
// - 权限 / 跑命令 / 改文件确认框（approval_prompt）优先级最高：命中即 stuck + escalate_parent，绝不自动按键；
//   框里原样显示的命令就算带着整段信任框或额度框原文也照样算确认框。inspect 不向这些终端发字、按键。
// - 额度选择框（quota_prompt → auto_quota_relaunch）按屏幕最底部的多行结构认：选项行 Wait until quota resets 单独成行，
//   同一块里另有 Quota limit reached… 标题行或 Keyboard: ↑/↓ … esc Close 提示行，或旧版菜单 Upgrade your plan + Switch model
//   各自成行；working / done / blocked 都认。只在 grep 输出、源码引号、测试日志这类普通输出里出现这些字样一律不算；
//   纯文字额度报错只在终端状态为 error 时算；换号停机提示（Automatic continue stopped … your login changed or ended）排除。
// - 首次进目录信任框（trust_prompt）：新启动 180 秒宽限内 → auto_trust_confirm；超过宽限 → escalate_parent。
import { afterEach, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  MIN, NOW, SEC, agyAt, bootWatchdog, brief, claudeAt, herdrStatus, inspectAll, stopWatchdogScenes, verdictOf, type Verdict,
} from "./watchdog-1168-test-fixture.ts";
import {
  AGY_EDIT_APPROVAL_QUOTA_DIFF, AGY_GREP_INDIVIDUAL_QUOTA, AGY_GREP_QUOTA_WORDS, AGY_GREP_QUOTA_WORDS_WORKING, AGY_PLAIN_QUOTA_TEXT,
  AGY_QUOTA_BOX, AGY_QUOTA_MENU, AGY_SWITCH_STOP_AFTER_BOX, AGY_TRUST, CLAUDE_EDIT_APPROVAL, CLAUDE_READ_QUOTA_SOURCE,
  CLAUDE_TEST_LOG_QUOTA, CLAUDE_TRUST, GENERIC_APPROVAL, SWITCH_STOP_MSG, agyRunApproval, claudeBashApproval,
} from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const STUCK_QUOTA = { verdict: "stuck", reasonKind: "quota_prompt", actionKind: "auto_quota_relaunch" } as const;
const STUCK_APPROVAL = { verdict: "stuck", reasonKind: "approval_prompt", actionKind: "escalate_parent" } as const;
const HEALTHY = { verdict: "healthy", reasonKind: null, actionKind: "none" } as const;

/** 起这些 AI 的负责人 t9（1 分钟前刚有动静，健康）。 */
const LEAD = claudeAt("t9", { labels: { "orca.role": "lead", "orca.name": "lead-1168" } });
const underLead = (t: HerdrTerminal): HerdrTerminal => ({ ...t, parent: "t9" });
/** 刚起 60 秒（在 180 秒信任宽限内）。 */
const fresh = { created_ms: NOW - 60 * SEC, status_ms: NOW - 50 * SEC } as const;
const permission = (msg: string) => herdrStatus("blocked", "claude-code", { kind: "permission", msg });

const tailOf = (v: Verdict): string => v.evidence.screenTailLines.join("\n");

it("#1168 标准1：agy 底部额度整框（新版标题 + 键盘提示、旧版 Upgrade/Switch 菜单）在 working、done、blocked 下都判 quota_prompt 并给 auto_quota_relaunch，证据带选项行", async () => {
  const { server } = await bootWatchdog({
    terminals: [agyAt("t1"), agyAt("t2", { status: herdrStatus("done", "agy") }), agyAt("t3", { status: herdrStatus("blocked", "agy") })],
    screens: { t1: AGY_QUOTA_BOX, t2: AGY_QUOTA_BOX, t3: AGY_QUOTA_MENU },
  });
  const out = await inspectAll(server);
  for (const address of ["t1", "t2", "t3"]) {
    const v = verdictOf(out, address);
    expect({ address, ...brief(v), aiProgram: v.aiProgram }).toEqual({ address, ...STUCK_QUOTA, aiProgram: "agy" });
    expect(tailOf(v), `${address} 的证据要带屏幕最后几行`).toContain("Wait until quota resets");
  }
});

it("#1168 标准1：纯文字额度报错只在终端 error 时算——agy / claude 的 error + 额度文案判 quota_prompt；working / done 时普通输出里的同样字样判 healthy", async () => {
  const agyQuota = "Quota limit reached for gemini-4-neon-high";
  const claudeQuota = "Claude usage limit reached. Your limit will reset at 5pm.";
  const { server } = await bootWatchdog({
    terminals: [
      agyAt("t1", { status: herdrStatus("error", "agy", { msg: agyQuota }) }),
      claudeAt("t2", { status: herdrStatus("error", "claude-code", { msg: claudeQuota }) }),
      agyAt("t3"),
      claudeAt("t4", { status: herdrStatus("done", "claude-code") }),
    ],
    screens: { t1: `✗ ${agyQuota}\n`, t2: `⏺ ${claudeQuota}\n> `, t3: AGY_PLAIN_QUOTA_TEXT, t4: CLAUDE_TEST_LOG_QUOTA },
  });
  const out = await inspectAll(server);
  expect({ ...brief(verdictOf(out, "t1")), aiProgram: verdictOf(out, "t1").aiProgram }).toEqual({ ...STUCK_QUOTA, aiProgram: "agy" });
  expect({ ...brief(verdictOf(out, "t2")), aiProgram: verdictOf(out, "t2").aiProgram }).toEqual({ ...STUCK_QUOTA, aiProgram: "claude" });
  expect(brief(verdictOf(out, "t3")), "agy working、普通输出里一句额度报错（在退避重试）").toEqual(HEALTHY);
  expect(brief(verdictOf(out, "t4")), "claude done、测试日志里的用例名带额度词").toEqual(HEALTHY);
});

it("#1168 防误杀：done / working 的终端只在 grep 输出、源码引号里出现额度框字样（不构成底部多行整框）时判 healthy，绝不判 quota_prompt", async () => {
  const { server } = await bootWatchdog({
    terminals: [
      agyAt("t1", { status: herdrStatus("done", "agy") }),
      agyAt("t2"),
      agyAt("t3", { status: herdrStatus("done", "agy") }),
      claudeAt("t4", { status: herdrStatus("done", "claude-code") }),
    ],
    screens: { t1: AGY_GREP_QUOTA_WORDS, t2: AGY_GREP_QUOTA_WORDS_WORKING, t3: AGY_GREP_INDIVIDUAL_QUOTA, t4: CLAUDE_READ_QUOTA_SOURCE },
  });
  const out = await inspectAll(server);
  const labels = { t1: "agy done + 带引号的 grep 结果", t2: "agy working + 同一条 grep", t3: "agy done + grep individual quota", t4: "claude done + 读源码（每个词单独成行但带引号）" };
  for (const [address, label] of Object.entries(labels)) expect(brief(verdictOf(out, address)), label).toEqual(HEALTHY);
});

it("#1168 标准1：换号停机提示（Automatic continue stopped … your login changed or ended）排除，不判 quota_prompt、不给换号重起", async () => {
  const { server } = await bootWatchdog({
    terminals: [
      agyAt("t1", { status: herdrStatus("done", "agy") }),
      agyAt("t2", { status: herdrStatus("error", "agy", { msg: SWITCH_STOP_MSG }) }),
    ],
    screens: { t1: AGY_SWITCH_STOP_AFTER_BOX, t2: `${SWITCH_STOP_MSG}\n` },
  });
  const out = await inspectAll(server);
  for (const address of ["t1", "t2"]) {
    const v = verdictOf(out, address);
    expect({ address, reasonKind: v.reasonKind }).not.toEqual({ address, reasonKind: "quota_prompt" });
    expect({ address, actionKind: v.actionKind }).not.toEqual({ address, actionKind: "auto_quota_relaunch" });
  }
});

it("#1168 标准1：claude / agy 首次进目录信任框——刚起 60 秒判 trust_prompt + auto_trust_confirm；起了 30 分钟的老终端降为 escalate_parent", async () => {
  const { server } = await bootWatchdog({
    terminals: [
      LEAD,
      underLead(claudeAt("t1", { ...fresh, status: herdrStatus("idle", "claude-code") })),
      underLead(agyAt("t2", fresh)),
      underLead(claudeAt("t3", { created_ms: NOW - 30 * MIN, status: herdrStatus("idle", "claude-code"), status_ms: NOW - 29 * MIN })),
    ],
    screens: { t1: CLAUDE_TRUST, t2: AGY_TRUST, t3: CLAUDE_TRUST },
  });
  const out = await inspectAll(server);
  const trust = (actionKind: string) => ({ verdict: "stuck", reasonKind: "trust_prompt", actionKind });
  expect(brief(verdictOf(out, "t1")), "claude 新启动").toEqual(trust("auto_trust_confirm"));
  expect(brief(verdictOf(out, "t2")), "agy 新启动").toEqual(trust("auto_trust_confirm"));
  expect(brief(verdictOf(out, "t3")), "claude 老终端（超过 180 秒宽限）").toEqual(trust("escalate_parent"));
  expect(tailOf(verdictOf(out, "t2"))).toContain("Do you trust the files in this folder?");
});

it("#1168 标准1：claude 跑命令 / 改文件确认框、agy 跑命令确认框、其他程序（通用回退）确认框都判 approval_prompt + escalate_parent，查询时不向它们发字或按键", async () => {
  const command = "pnpm vitest run apps/server";
  const { server, scene } = await bootWatchdog({
    terminals: [
      LEAD,
      underLead(claudeAt("t1", { status: permission(`Allow Bash(${command})?`) })),
      underLead(claudeAt("t2", { status: permission("Allow Edit(watchdog-engine.ts)?") })),
      underLead(agyAt("t3")),
      underLead(agyAt("t4", { argv: ["codex"], status: herdrStatus("working", "codex") })),
    ],
    screens: { t1: claudeBashApproval(command), t2: CLAUDE_EDIT_APPROVAL, t3: agyRunApproval([`$ ${command}`]), t4: GENERIC_APPROVAL },
  });
  const out = await inspectAll(server);
  for (const address of ["t1", "t2", "t3", "t4"]) {
    const v = verdictOf(out, address);
    expect({ address, ...brief(v) }).toEqual({ address, ...STUCK_APPROVAL });
    expect(tailOf(v), `${address} 的证据要带确认框`).toMatch(/Do you want to (?:proceed|make this edit)/u);
    expect(scene.actionsOn(address), `${address} 停在确认框上，绝不能替它按键或发字`).toEqual([]);
  }
  expect(brief(verdictOf(out, "t9")), "负责人 1 分钟前刚有动静").toEqual(HEALTHY);
});

it("#1168 防误杀：确认框优先——新启动终端的确认框里原样显示信任框文字、改文件 diff 里是整段额度框，仍判 approval_prompt，不给自动确认或换号", async () => {
  const trustCommand = 'grep -n "Yes, I trust this folder" bin/trial.py';
  const heredoc = ["$ cat <<'EOF' > fixtures/trust.txt", "Do you trust the files in this folder?", "❯ 1. Trust this directory", "  2. Don't trust, exit", "EOF"];
  const { server, scene } = await bootWatchdog({
    terminals: [
      LEAD,
      underLead(claudeAt("t1", { ...fresh, status: permission(`Allow Bash(${trustCommand})?`) })),
      underLead(agyAt("t2", fresh)),
      underLead(agyAt("t3", fresh)),
    ],
    screens: { t1: claudeBashApproval(trustCommand), t2: agyRunApproval(heredoc), t3: AGY_EDIT_APPROVAL_QUOTA_DIFF },
  });
  const out = await inspectAll(server);
  const labels = { t1: "claude 确认框里的命令带 Yes, I trust this folder", t2: "agy 确认框里是整段信任框原文", t3: "agy 改文件 diff 是整段额度框" };
  for (const [address, label] of Object.entries(labels)) {
    expect(brief(verdictOf(out, address)), label).toEqual(STUCK_APPROVAL);
    expect(scene.actionsOn(address), label).toEqual([]);
  }
});

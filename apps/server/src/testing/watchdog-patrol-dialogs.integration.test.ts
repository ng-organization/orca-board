import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { HerdrMachineView, HerdrRunParams, HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { inspectAll, verdictOf } from "./watchdog-1168-test-fixture.ts";
import {
  MIN, NOW, PROJECT_ID, agyAt, bootPatrolRig, claudeAt, herdrStatus, liaisonAt, postSessionEnd, pushTexts,
  stopWatchdogScenes, waitNextPatrolRound, waitUntil, writeProductRoster,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_QUOTA_BOX, AGY_WORKING, LIAISON_ERROR, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const FAST_TOML = "[limits]\nsupervisor_interval_seconds = 1\nstall_minutes = 20\nbackground_wait_minutes = 60\n";
const BACK_AT_SHELL: HerdrTerminal["foreground"] = { pid: 201, name: "zsh", argv: ["-zsh"], cwd: "/work/repo" };
const REMOTE_MACHINE: HerdrMachineView = {
  id: "core-remote-box", name: "remote-box", target: "remote-box", host: "remote-box", version: "1", state: "connected", why: null,
};
const ASKING_SCREEN = "Which database should we use?\n\n❯ 1. Postgres\n  2. SQLite\n  3. Type something.\n  4. Chat about this\n";
const HookSettingsSchema = z.object({
  hooks: z.object({
    SessionEnd: z.array(z.object({ hooks: z.array(z.object({ command: z.string().min(1) })).min(1) })).min(1),
  }),
});

const hookedLabels = (name: string): Record<string, string> => ({
  "orca.managed": "1", "orca.provider": "claude_code", "orca.name": name,
});

function runHookCommand(command: string, env: Readonly<Record<string, string>>, input: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile("/bin/sh", ["-c", command], { env: { PATH: process.env["PATH"] ?? "", ...env } }, (err) => {
      if (err === null) resolve();
      else reject(new Error("SessionEnd hook command failed", { cause: err }));
    });
    child.stdin?.end(JSON.stringify(input));
  });
}

async function bootLeadWithHelper(toml: string) {
  return bootPatrolRig({
    toml,
    terminals: [
      claudeAt("t-lead", { labels: { group: "wg-1965-dialog", "orca.role": "lead", "orca.name": "lead-dialog" } }),
      claudeAt("t-helper", { parent: "t-lead", labels: { "orca.name": "helper-dialog" } }),
    ],
    screens: { "t-lead": AGY_WORKING, "t-helper": AGY_WORKING },
    prepareScene: (scene) => { writeProductRoster(scene, "wg-1965-dialog", "t-lead"); },
  });
}

it("装上的 SessionEnd 钩子真的会上报：自己退出的 Claude 不推意外退出，没报过的照推", async () => {
  let launch: HerdrRunParams | undefined;
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: ["t-launched", "t-crashed"].map((address) =>
      claudeAt(address, { status: herdrStatus("done", "claude-code"), reported: true, labels: hookedLabels(`name-of-${address}`) })),
    onRunTerminal: (params) => {
      launch = params;
      return claudeAt("t-launched", { labels: hookedLabels("name-of-t-launched") });
    },
  });
  expect((await rig.server.agentLaunchService.launchAgent({ provider: "claude_code", args: [], isWorkerRole: false })).ok).toBe(true);
  const settingsPath = launch?.argv[launch.argv.indexOf("--settings") + 1] ?? "";
  const command = parseJson(readFileSync(settingsPath, "utf8"), HookSettingsSchema).hooks.SessionEnd[0]?.hooks[0]?.command ?? "";

  await runHookCommand(command, { ...launch?.env, HC_TERMINAL_ID: "t-launched" }, {
    hook_event_name: "SessionEnd", session_id: "session-1", cwd: "/work/repo", reason: "prompt_input_exit",
  });
  await rig.clearStatus("t-launched", BACK_AT_SHELL);
  await rig.clearStatus("t-crashed", BACK_AT_SHELL);

  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("name-of-t-crashed"); }, "等待没报过收尾的推手机");
  await waitNextPatrolRound(rig.server);
  expect(pushTexts(rig.readPushes()), "钩子报过 prompt_input_exit 的不得推意外退出").not.toContain("name-of-t-launched");
});

it("后台重启以后，重启前自己退出的 Claude 仍不推意外退出", async () => {
  const terminals = ["t-exited", "t-crashed"].map((address) =>
    claudeAt(address, { status: null, reported: true, foreground: BACK_AT_SHELL, labels: hookedLabels(`name-of-${address}`) }));
  const first = await bootPatrolRig({ toml: FAST_TOML, terminals });
  expect(await postSessionEnd(first.server, "m1:t-exited", "prompt_input_exit")).toBe(200);
  await first.stop();

  const second = await bootPatrolRig({ root: first.root, toml: FAST_TOML, terminals });
  await waitUntil(() => { expect(pushTexts(second.readPushes())).toContain("name-of-t-crashed"); }, "等待没报过收尾的推手机");
  await waitNextPatrolRound(second.server);
  expect(pushTexts(second.readPushes())).not.toContain("name-of-t-exited");
});

it("收尾已经报到、状态还没清掉的那一轮，不把收尾记录当旧的擦掉", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: ["t-exiting", "t-crashed"].map((address) => claudeAt(address, { reported: true, labels: hookedLabels(`name-of-${address}`) })),
  });
  expect(await postSessionEnd(rig.server, "m1:t-exiting", "prompt_input_exit")).toBe(200);
  await waitNextPatrolRound(rig.server);
  await rig.clearStatus("t-exiting", BACK_AT_SHELL);
  await rig.clearStatus("t-crashed", BACK_AT_SHELL);

  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("name-of-t-crashed"); }, "等待没报过收尾的推手机");
  await waitNextPatrolRound(rig.server);
  expect(pushTexts(rig.readPushes())).not.toContain("name-of-t-exiting");
});

it("自己退出、终端回到 shell 的 Claude，看板不再当成 AI 列着", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [claudeAt("t-exited", { status: null, reported: true, foreground: BACK_AT_SHELL, labels: hookedLabels("exited") })],
  });
  expect(await postSessionEnd(rig.server, "m1:t-exited", "prompt_input_exit")).toBe(200);
  await waitNextPatrolRound(rig.server);
  const listed = rig.server.boardService.listAgents({ kind: "owner" }).projects.flatMap((project) => project.agents);
  expect(listed.map((agent) => agent.terminalId)).toEqual([]);
});

it("自己开的 AI 停在确认框上：状态提醒和巡检合起来只推一次", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [claudeAt("t-solo", { labels: { "orca.name": "solo-approval" } })],
    screens: { "t-solo": claudeBashApproval("pnpm build") },
  });
  await rig.scene.core.setStatus("t-solo", herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(pnpm build)?" }), NOW);
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("solo-approval"); }, "等待确认框提醒");
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(rig.readPushes().filter((push) => push.body.includes("solo-approval"))).toHaveLength(1);
});

it("第 134 条：产品帮手停在问题上，先叫上级、满 5 分钟没处理推手机一次", async () => {
  const rig = await bootLeadWithHelper(FAST_TOML);
  await rig.scene.core.setStatus("t-helper", herdrStatus("blocked", "claude-code", { kind: "question", msg: "Which database?" }), NOW);
  await waitUntil(() => { expect(rig.sentTo("t-lead").join("\n")).toContain("helper-dialog"); }, "等待叫醒上级");
  expect(pushTexts(rig.readPushes())).not.toContain("helper-dialog");

  rig.advanceMinutes(6);
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("helper-dialog"); }, "等待上级超时后推手机");
});

it("第 134 条：等上级的时限从配置读", async () => {
  const rig = await bootLeadWithHelper(`${FAST_TOML}parent_wait_minutes = 2\n`);
  await rig.scene.core.setStatus("t-helper", herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(pnpm build)?" }), NOW);
  await waitUntil(() => { expect(rig.sentTo("t-lead").join("\n")).toContain("helper-dialog"); }, "等待叫醒上级");

  rig.advanceMinutes(3);
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("helper-dialog"); }, "等待满 2 分钟推手机");
});

it("推送里写的上级名字也过隐私过滤：帮手的上级名含私人词时，手机上看不到原文", async () => {
  const secretWord = "zz-private-codename-zz";
  let privateConfigPath = "";
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-owner", { labels: { "orca.name": `owner-${secretWord}` } }),
      claudeAt("t-owner-helper", { parent: "t-owner", status_ms: NOW - 30 * MIN, labels: { "orca.name": "plain-helper" } }),
    ],
    screens: { "t-owner": AGY_WORKING, "t-owner-helper": AGY_WORKING },
    prepareScene: (scene, rootDir) => {
      expect(scene.core).toBeDefined();
      privateConfigPath = join(rootDir, "private-gitleaks.toml");
      writeFileSync(privateConfigPath, "", "utf8");
    },
    alerts: {
      privacy: {
        get privateConfigPath(): string { return privateConfigPath; },
        scanLines: ({ lines }) => {
          const findings = lines.filter(({ text }) => text.includes(secretWord))
            .map(({ location }) => ({ category: "private_word" as const, ruleId: "private-word", location, isPathMatch: false }));
          return Promise.resolve(findings.length > 0 ? { kind: "leaks", findings } : { kind: "clean" });
        },
      },
    },
  });
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("plain-helper"); }, "等待帮手卡住推手机");
  expect(pushTexts(rig.readPushes())).not.toContain(secretWord);
});

it("没有对接时，产品组长出错或意外退出要推手机，不因旧扫描报过就没人知道", async () => {
  const lead = (address: string, patch: Partial<HerdrTerminal>): HerdrTerminal =>
    claudeAt(address, { ...patch, labels: { "orca.role": "lead", "orca.name": `name-of-${address}` } });
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      lead("t-lead-error", { status: herdrStatus("error", "claude-code", { msg: "API Error: 529 Overloaded" }), status_ms: NOW - 5 * MIN }),
      lead("t-lead-gone", { state: "finished", status: null, exit_code: 1, reason: "exited", finished_ms: NOW - 5 * MIN }),
    ],
    screens: { "t-lead-error": LIAISON_ERROR },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1965-error1", "t-lead-error");
      writeProductRoster(scene, "wg-1965-gone01", "t-lead-gone");
    },
  });
  await waitUntil(() => {
    const pushed = pushTexts(rig.readPushes());
    expect(pushed).toContain("name-of-t-lead-error");
    expect(pushed).toContain("name-of-t-lead-gone");
  }, "等待没有对接的组长推手机");
});

it("别的电脑上的 Claude 自己退出、报过收尾：同样不推意外退出，没报过的照推", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    machines: [REMOTE_MACHINE],
    terminals: ["t-exited", "t-crashed"].map((address) =>
      claudeAt(`remote-box/${address}`, { status: null, reported: true, foreground: BACK_AT_SHELL, labels: hookedLabels(`name-of-${address}`) })),
  });
  const machineCode = rig.server.boardService.listMachineStates().find((machine) => machine.hcMachineName === "remote-box")?.machineCode ?? "";
  expect(await postSessionEnd(rig.server, `${machineCode}:t-exited`, "prompt_input_exit")).toBe(200);
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("name-of-t-crashed"); }, "等待没报过收尾的推手机");
  await waitNextPatrolRound(rig.server);
  expect(pushTexts(rig.readPushes())).not.toContain("name-of-t-exited");
  const inspected = await inspectAll(rig.server);
  expect(["t-exited", "t-crashed"].map((address) => verdictOf(inspected, `remote-box/${address}`).verdict)).toEqual(["healthy", "stuck"]);
});

it("产品组长做完闲着报过一次以后，再开工又没动静：照样叫醒对接", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison", { project: PROJECT_ID, statusMs: NOW - MIN }),
      claudeAt("t-lead", { status: herdrStatus("done", "claude-code"), status_ms: NOW - 30 * MIN, labels: { "orca.role": "lead", "orca.name": "lead-again" } }),
    ],
    screens: { "t-liaison": AGY_WORKING, "t-lead": AGY_WORKING },
    prepareScene: (scene) => { writeProductRoster(scene, "wg-1965-again1", "t-lead"); },
  });
  await waitUntil(() => { expect(rig.sentTo("t-liaison").join("\n")).toContain("lead_stalled"); }, "等待旧扫描报组长闲着");
  await rig.scene.core.setStatus("t-lead", herdrStatus("working", "claude-code"), rig.scene.core.clock.nowMs);
  const told = rig.sentTo("t-liaison").length;
  rig.advanceMinutes(25);
  await waitUntil(() => { expect(rig.sentTo("t-liaison").slice(told).join("\n")).toContain("lead-again"); }, "等待组长再次没动静时叫醒对接");
});

it.each<{ readonly what: string; readonly screen: string; readonly status: HerdrStatus }>([
  { what: "额度框、状态报出错", screen: AGY_QUOTA_BOX, status: herdrStatus("error", "agy", { msg: "quota exhausted" }) },
  { what: "额度框、状态报等你", screen: AGY_QUOTA_BOX, status: herdrStatus("blocked", "agy", { msg: "quota exhausted" }) },
  { what: "接口出错", screen: LIAISON_ERROR, status: herdrStatus("error", "agy", { msg: "API Error: 529 Overloaded" }) },
])("自己开的 AI 停在同一件事上（$what）：状态提醒和巡检合起来只推一次", async ({ screen, status }) => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [agyAt("t-solo", { labels: { "orca.name": "solo-once" } })],
    screens: { "t-solo": screen },
  });
  await rig.scene.core.setStatus("t-solo", status, NOW);
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("solo-once"); }, "等待推手机");
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(rig.readPushes().map((push) => push.body)).toHaveLength(1);
});

it("状态提醒先推、巡检后到：同一次出错不再推第二遍", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [claudeAt("t-solo", { labels: { "orca.name": "solo-late-patrol" } })],
  });
  const patrolMayRead = Promise.withResolvers<undefined>();
  let reads = 0;
  rig.scene.client.readTerminalScreen = async () => {
    await patrolMayRead.promise;
    reads += 1;
    return { text: LIAISON_ERROR, complete: true, how: "fake-tail", why: null };
  };
  await rig.scene.core.setStatus("t-solo", herdrStatus("error", "claude-code", { msg: "API Error: 529 Overloaded" }), NOW);
  await waitUntil(() => { expect(pushTexts(rig.readPushes())).toContain("solo-late-patrol"); }, "等待状态提醒先推");
  patrolMayRead.resolve(undefined);
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(reads).toBeGreaterThan(0);
  expect(rig.readPushes()).toHaveLength(1);
});

it("第 134 条：产品帮手报「等你」、没说是哪一种，屏幕上是问题：照样先叫上级", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      claudeAt("t-lead", { labels: { "orca.role": "lead", "orca.name": "lead-asked" } }),
      claudeAt("t-helper", { parent: "t-lead", labels: { "orca.name": "helper-asking" } }),
    ],
    screens: { "t-lead": AGY_WORKING, "t-helper": ASKING_SCREEN },
    prepareScene: (scene) => { writeProductRoster(scene, "wg-1965-asking", "t-lead"); },
  });
  await rig.scene.core.setStatus("t-helper", herdrStatus("blocked", "claude-code", { msg: "Waiting for your input" }), NOW);
  await waitUntil(() => { expect(rig.sentTo("t-lead").join("\n")).toContain("helper-asking"); }, "等待叫醒上级");
});

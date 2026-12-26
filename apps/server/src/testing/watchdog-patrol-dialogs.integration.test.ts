import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkGroupRosterDocSchema, parseJson, workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { HerdrMachineView, HerdrRunParams, HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { deviceApi } from "../device-revoke-test-fixture.ts";
import { inspectAll, verdictOf } from "./watchdog-1168-test-fixture.ts";
import {
  MIN, NOW, PROJECT_ID, agyAt, bootPatrolRig, claudeAt, herdrStatus, liaisonAt, postSessionEnd, pushTexts,
  stopWatchdogScenes, waitNextPatrolRound, waitUntil, writeProductRoster,
} from "./watchdog-patrol-test-fixture.ts";
import { AGY_QUOTA_BOX, AGY_TRUST, AGY_WORKING, LIAISON_ERROR, claudeBashApproval } from "./watchdog-screens-1168-test-fixture.ts";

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

type MatrixReason = "stalled" | "error" | "quota" | "waiting" | "exit";
type MatrixArrival = "legacy" | "status" | "patrol";
type MatrixPlace = "local" | "remote";

interface MatrixRow {
  readonly reason: MatrixReason;
  readonly firstArrival: MatrixArrival;
  readonly place: MatrixPlace;
  readonly hasLiaison: boolean;
  readonly expectLiaison: number;
  readonly expectPhone: number;
  readonly expectQuotaText: boolean;
}

interface RepeatRow {
  readonly what: string;
  readonly reason: Exclude<MatrixReason, "exit">;
  readonly hasLiaison: boolean;
}

const MATRIX_ROWS: readonly MatrixRow[] = [
  { reason: "stalled", firstArrival: "legacy", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "stalled", firstArrival: "legacy", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "stalled", firstArrival: "patrol", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "stalled", firstArrival: "patrol", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "stalled", firstArrival: "patrol", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "stalled", firstArrival: "patrol", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "error", firstArrival: "legacy", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "error", firstArrival: "legacy", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "error", firstArrival: "status", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "error", firstArrival: "status", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "error", firstArrival: "patrol", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "error", firstArrival: "patrol", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "error", firstArrival: "patrol", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "error", firstArrival: "patrol", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "quota", firstArrival: "status", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "quota", firstArrival: "status", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "quota", firstArrival: "patrol", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "quota", firstArrival: "patrol", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "quota", firstArrival: "patrol", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: true },
  { reason: "quota", firstArrival: "patrol", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: true },
  { reason: "waiting", firstArrival: "status", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "waiting", firstArrival: "status", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "waiting", firstArrival: "patrol", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "waiting", firstArrival: "patrol", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "waiting", firstArrival: "patrol", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "waiting", firstArrival: "patrol", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 1, expectQuotaText: false },
  { reason: "exit", firstArrival: "legacy", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "exit", firstArrival: "legacy", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "exit", firstArrival: "patrol", place: "local", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "exit", firstArrival: "patrol", place: "remote", hasLiaison: true, expectLiaison: 1, expectPhone: 0, expectQuotaText: false },
  { reason: "exit", firstArrival: "patrol", place: "local", hasLiaison: false, expectLiaison: 0, expectPhone: 0, expectQuotaText: false },
  { reason: "exit", firstArrival: "patrol", place: "remote", hasLiaison: false, expectLiaison: 0, expectPhone: 0, expectQuotaText: false },
];

const REPEAT_ROWS: readonly RepeatRow[] = [
  { what: "组长闲着报过 lead_stalled 后再开工又卡住（有对接）", reason: "stalled", hasLiaison: true },
  { what: "组长闲着报过一次后再开工又卡住（无对接）", reason: "stalled", hasLiaison: false },
  { what: "出错报过一次后再开工又出错（无对接）", reason: "error", hasLiaison: false },
  { what: "额度报过一次后再开工又满额度（无对接）", reason: "quota", hasLiaison: false },
  { what: "等你报过一次后再开工又等你（无对接）", reason: "waiting", hasLiaison: false },
];

function buildMatrixTarget(row: MatrixRow, address: string, name: string): {
  readonly terminal: HerdrTerminal;
  readonly screen: string;
} {
  const labels = row.hasLiaison ? { "orca.role": "lead", "orca.name": name } : { "orca.name": name };
  switch (row.reason) {
    case "stalled": {
      const silentMinutes = row.firstArrival === "patrol" && row.place === "remote" ? 65 : 30;
      return {
        terminal: claudeAt(address, {
          status: herdrStatus(row.firstArrival === "legacy" ? "done" : "working", "claude-code"),
          status_ms: NOW - silentMinutes * MIN,
          labels,
        }),
        screen: AGY_WORKING,
      };
    }
    case "error":
      return {
        terminal: claudeAt(address, {
          status: herdrStatus("error", "claude-code", { msg: "API Error: 529 Overloaded" }),
          status_ms: NOW - 5 * MIN,
          labels,
        }),
        screen: LIAISON_ERROR,
      };
    case "quota":
      return {
        terminal: agyAt(address, {
          status: herdrStatus("error", "agy", { msg: "quota exhausted" }),
          status_ms: NOW - 5 * MIN,
          labels,
        }),
        screen: AGY_QUOTA_BOX,
      };
    case "waiting":
      return {
        terminal: claudeAt(address, {
          status: herdrStatus("blocked", "claude-code", { kind: "permission", msg: "Allow Bash(pnpm build)?" }),
          status_ms: NOW - 5 * MIN,
          labels,
        }),
        screen: claudeBashApproval("pnpm build"),
      };
    case "exit":
      return {
        terminal: claudeAt(address, {
          state: "finished",
          status: null,
          exit_code: 1,
          reason: "exited",
          finished_ms: NOW - 5 * MIN,
          labels,
        }),
        screen: "",
      };
  }
}

function liaisonHitsFor(
  rig: Awaited<ReturnType<typeof bootPatrolRig>>,
  targetName: string,
  targetAddress?: string,
): readonly string[] {
  return rig.sentTo("t-liaison").filter((text) =>
    text.includes(targetName)
    || text.includes("lead_")
    || (targetAddress !== undefined && text.includes(`quota-exhausted lead "${targetAddress}"`)),
  );
}

function phoneHitsFor(rig: Awaited<ReturnType<typeof bootPatrolRig>>, targetName: string): readonly { readonly title: string; readonly body: string }[] {
  return rig.readPushes().filter((push) => push.body.includes(targetName));
}

async function waitFirstMatrixSignal(
  rig: Awaited<ReturnType<typeof bootPatrolRig>>,
  row: MatrixRow,
  address: string,
  terminal: HerdrTerminal,
  screen: string,
  targetName: string,
): Promise<void> {
  if (row.firstArrival === "status") {
    const patrolMayRead = Promise.withResolvers<undefined>();
    rig.scene.client.readTerminalScreen = async () => {
      await patrolMayRead.promise;
      return { text: screen, complete: true, how: "fake-tail", why: null };
    };
    if (terminal.status !== null && terminal.status !== undefined) await rig.scene.core.setStatus(address, terminal.status, NOW);
    await waitUntil(() => { expect(phoneHitsFor(rig, targetName)).toHaveLength(1); }, "等待状态提醒先推手机");
    patrolMayRead.resolve(undefined);
    return;
  }
  if (row.expectLiaison > 0) {
    await waitUntil(() => { expect(liaisonHitsFor(rig, targetName, address)).toHaveLength(row.expectLiaison); }, "等待通知上级");
    return;
  }
  await waitUntil(() => { expect(phoneHitsFor(rig, targetName)).toHaveLength(row.expectPhone); }, "等待推送手机");
}

function buildRepeatFixture(row: RepeatRow, targetName: string): {
  readonly terminal: HerdrTerminal;
  readonly screen: string;
} {
  const labels = row.hasLiaison ? { "orca.role": "lead", "orca.name": targetName } : { "orca.name": targetName };
  const target = buildMatrixTarget({
    reason: row.reason,
    firstArrival: row.hasLiaison ? "legacy" : "patrol",
    place: "local",
    hasLiaison: row.hasLiaison,
    expectLiaison: row.hasLiaison ? 1 : 0,
    expectPhone: row.hasLiaison ? 0 : 1,
    expectQuotaText: row.reason === "quota",
  }, "t-re", targetName);
  return { terminal: { ...target.terminal, labels }, screen: target.screen };
}

async function waitFirstRepeatHit(
  rig: Awaited<ReturnType<typeof bootPatrolRig>>,
  hasLiaison: boolean,
  targetName: string,
): Promise<void> {
  await waitUntil(() => {
    const count = hasLiaison ? liaisonHitsFor(rig, targetName).length : phoneHitsFor(rig, targetName).length;
    expect(count).toBeGreaterThanOrEqual(1);
  }, hasLiaison ? "等待第一次通知上级" : "等待第一次推手机");
}

async function waitSecondRepeatHit(
  rig: Awaited<ReturnType<typeof bootPatrolRig>>,
  hasLiaison: boolean,
  targetName: string,
  toldBefore: number,
  pushedBefore: number,
): Promise<number> {
  let latest = 0;
  await waitUntil(() => {
    latest = hasLiaison ? rig.sentTo("t-liaison").length - toldBefore : phoneHitsFor(rig, targetName).length - pushedBefore;
    expect(latest).toBeGreaterThanOrEqual(1);
  }, hasLiaison ? "等待再次通知上级" : "等待再次推手机");
  return latest;
}

it.each(MATRIX_ROWS)(
  "矩阵：$reason × $firstArrival × $place × 对接=$hasLiaison → 上级 $expectLiaison 次、手机 $expectPhone 次",
  async (row) => {
    const targetName = `mx-${row.reason}-${row.firstArrival}-${row.place}-${row.hasLiaison ? "l" : "n"}`;
    const address = row.place === "remote" ? "remote-box/t-mx" : "t-mx";
    const { terminal, screen } = buildMatrixTarget(row, address, targetName);
    const initialTerminal: HerdrTerminal = row.firstArrival === "status"
      ? {
          ...terminal,
          status: herdrStatus("working", row.reason === "quota" ? "agy" : "claude-code"),
          status_ms: NOW - 6 * MIN,
        }
      : terminal;
    const terminals: HerdrTerminal[] = row.hasLiaison
      ? [liaisonAt("t-liaison", { project: PROJECT_ID, statusMs: NOW - MIN }), initialTerminal]
      : [initialTerminal];
    const rig = await bootPatrolRig({
      toml: FAST_TOML,
      ...(row.place === "remote" ? { machines: [REMOTE_MACHINE] } : {}),
      terminals,
      screens: { [address]: screen, ...(row.hasLiaison ? { "t-liaison": AGY_WORKING } : {}) },
      prepareScene: (scene) => {
        if (row.hasLiaison) writeProductRoster(scene, "wg-1965-matrix", address);
      },
    });
    await waitFirstMatrixSignal(rig, row, address, terminal, screen, targetName);
    await waitNextPatrolRound(rig.server);
    await waitNextPatrolRound(rig.server);
    const phoneHits = phoneHitsFor(rig, targetName);
    expect(liaisonHitsFor(rig, targetName, address)).toHaveLength(row.expectLiaison);
    expect(phoneHits).toHaveLength(row.expectPhone);
    const quotaTextMatches = phoneHits.map((push) => `${push.title}\n${push.body}`).join("\n");
    expect(!row.expectQuotaText || /额度|quota/iu.test(quotaTextMatches)).toBe(true);
  },
);

it.each(REPEAT_ROWS)("报过以后又开工、又卡住要再报：$what", async (row) => {
  const targetName = `re-${row.reason}-${row.hasLiaison ? "l" : "n"}`;
  const { terminal, screen } = buildRepeatFixture(row, targetName);
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: row.hasLiaison
      ? [liaisonAt("t-liaison", { project: PROJECT_ID, statusMs: NOW - MIN }), terminal]
      : [terminal],
    screens: { "t-re": screen, ...(row.hasLiaison ? { "t-liaison": AGY_WORKING } : {}) },
    prepareScene: (scene) => {
      if (row.hasLiaison) writeProductRoster(scene, "wg-1965-repeat", "t-re");
    },
  });
  await waitFirstRepeatHit(rig, row.hasLiaison, targetName);
  const toldBefore = rig.sentTo("t-liaison").length;
  const pushedBefore = phoneHitsFor(rig, targetName).length;
  const workingNow = rig.scene.core.clock.nowMs + 1_000;
  rig.scene.core.clock.nowMs = workingNow;
  await rig.scene.core.setStatus("t-re", herdrStatus("working", row.reason === "quota" ? "agy" : "claude-code"), workingNow);
  await waitNextPatrolRound(rig.server);
  if (row.reason === "stalled") {
    rig.advanceMinutes(25);
  } else if (terminal.status !== null && terminal.status !== undefined) {
    const againNow = rig.scene.core.clock.nowMs + 1_000;
    rig.scene.core.clock.nowMs = againNow;
    await rig.scene.core.setStatus("t-re", terminal.status, againNow);
  }
  expect(await waitSecondRepeatHit(rig, row.hasLiaison, targetName, toldBefore, pushedBefore)).toBeGreaterThanOrEqual(1);
});

it("同一轮 working（status_ms 不变）：先停信任框、点掉后有新输出再停额度框，两次都要报", async () => {
  const statusMs = NOW - 5 * MIN;
  let screen = AGY_TRUST;
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [agyAt("t-same-working", { status: herdrStatus("working", "agy", { msg: "start" }), status_ms: statusMs, labels: { "orca.name": "same-working" } })],
    screens: { "t-same-working": screen },
  });
  rig.scene.client.readTerminalScreen = () => Promise.resolve({ text: screen, complete: true, how: "fake-tail", why: null });
  await waitUntil(() => { expect(phoneHitsFor(rig, "same-working")).toHaveLength(1); }, "等待信任框推送");
  screen = AGY_WORKING;
  rig.advanceMinutes(1);
  await rig.scene.core.setStatus("t-same-working", herdrStatus("working", "agy", { msg: "after-trust" }), statusMs);
  await waitNextPatrolRound(rig.server);
  screen = AGY_QUOTA_BOX;
  rig.advanceMinutes(1);
  await rig.scene.core.setStatus("t-same-working", herdrStatus("working", "agy", { msg: "hit-quota" }), statusMs);
  await waitUntil(() => { expect(phoneHitsFor(rig, "same-working")).toHaveLength(2); }, "等待同一轮 working 里的额度框推送");
});

it("没有状态的终端（没有 status_ms）：报过一次后有新输出再触发新原因，两次都要报", async () => {
  let screen = AGY_TRUST;
  let turn = 1;
  let title = "start";
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [agyAt("t-no-status", { status: null, status_ms: null, created_ms: NOW - 10 * MIN, turn, title, labels: { "orca.name": "no-status" } })],
    screens: { "t-no-status": screen },
    prepareScene: (scene) => {
      const origStart = scene.client.start.bind(scene.client);
      scene.client.start = (handlers) => origStart({
        ...handlers,
        onSnapshot: (snap) => handlers.onSnapshot({
          ...snap,
          terminals: snap.terminals.map((term) => term.address === "t-no-status" ? { ...term, status: null, status_ms: null, turn, title } : term),
        }),
      });
    },
  });
  const origList = rig.scene.client.listTerminals.bind(rig.scene.client);
  rig.scene.client.listTerminals = async (all) => {
    const listed = await origList(all);
    return {
      ...listed,
      terminals: listed.terminals.map((term) => term.address === "t-no-status" ? { ...term, status: null, status_ms: null, turn, title } : term),
    };
  };
  rig.scene.client.readTerminalScreen = () => Promise.resolve({ text: screen, complete: true, how: "fake-tail", why: null });
  await waitUntil(() => { expect(phoneHitsFor(rig, "no-status")).toHaveLength(1); }, "等待第一次信任框推送");
  screen = AGY_WORKING;
  turn = 2;
  title = "after-output";
  rig.advanceMinutes(1);
  await rig.scene.core.reconnect();
  await waitNextPatrolRound(rig.server);
  screen = AGY_QUOTA_BOX;
  turn = 3;
  title = "hit-quota";
  rig.advanceMinutes(1);
  await rig.scene.core.reconnect();
  await waitUntil(() => { expect(phoneHitsFor(rig, "no-status")).toHaveLength(2); }, "等待无状态终端新输出后的额度框推送");
});

it("额度粘性解除时机：同一轮 working 切出错或等你算同一次不重推，出现更新的 working 后再出额度必须再报", async () => {
  const firstWorkingMs = NOW - 5 * MIN;
  let screen = AGY_QUOTA_BOX;
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [agyAt("t-quota-sticky", { status: herdrStatus("working", "agy", { msg: "working-1" }), status_ms: firstWorkingMs, labels: { "orca.name": "quota-sticky" } })],
    screens: { "t-quota-sticky": screen },
  });
  rig.scene.client.readTerminalScreen = () => Promise.resolve({ text: screen, complete: true, how: "fake-tail", why: null });
  await waitUntil(() => { expect(phoneHitsFor(rig, "quota-sticky")).toHaveLength(1); }, "等待首次额度推送");
  await rig.scene.core.setStatus("t-quota-sticky", herdrStatus("error", "agy", { msg: "quota exhausted" }), firstWorkingMs);
  await waitNextPatrolRound(rig.server);
  expect(phoneHitsFor(rig, "quota-sticky")).toHaveLength(1);
  await rig.scene.core.setStatus("t-quota-sticky", herdrStatus("blocked", "agy", { msg: "quota exhausted" }), firstWorkingMs);
  await waitNextPatrolRound(rig.server);
  expect(phoneHitsFor(rig, "quota-sticky")).toHaveLength(1);
  screen = AGY_WORKING;
  const newerWorkingMs = rig.scene.core.clock.nowMs + 1_000;
  rig.scene.core.clock.nowMs = newerWorkingMs;
  await rig.scene.core.setStatus("t-quota-sticky", herdrStatus("working", "agy", { msg: "working-2" }), newerWorkingMs);
  await waitNextPatrolRound(rig.server);
  screen = AGY_QUOTA_BOX;
  const nextQuotaMs = rig.scene.core.clock.nowMs + 1_000;
  rig.scene.core.clock.nowMs = nextQuotaMs;
  await rig.scene.core.setStatus("t-quota-sticky", herdrStatus("error", "agy", { msg: "quota exhausted" }), nextQuotaMs);
  await waitUntil(() => { expect(phoneHitsFor(rig, "quota-sticky")).toHaveLength(2); }, "等待更新 working 后再出额度的第二次推送");
});

it("点了已读、终端结束都不清记录：巡检下一轮再扫到同一状态不能再推一遍", async () => {
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      agyAt("t-ack-keep", { status: herdrStatus("error", "agy", { msg: "API Error: 529 Overloaded" }), status_ms: NOW - 5 * MIN, turn: 1, labels: { "orca.name": "ack-keep" } }),
      claudeAt("t-exit-keep", { state: "finished", status: null, exit_code: 1, reason: "exited", finished_ms: NOW - 5 * MIN, labels: { "orca.role": "lead", "orca.name": "exit-keep" } }),
    ],
    screens: { "t-ack-keep": LIAISON_ERROR, "t-exit-keep": "" },
    prepareScene: (scene) => { writeProductRoster(scene, "wg-1965-exit01", "t-exit-keep"); },
  });
  await waitUntil(() => {
    expect(phoneHitsFor(rig, "ack-keep")).toHaveLength(1);
    expect(phoneHitsFor(rig, "exit-keep")).toHaveLength(1);
  }, "等待第一次推送");
  const ackRes = await deviceApi(rig.server, "POST", "/agents/m1%3At-ack-keep/read", {
    token: rig.server.ownerToken,
    body: { upToTurn: 1 },
  });
  expect(ackRes.status).toBe(200);
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(phoneHitsFor(rig, "ack-keep")).toHaveLength(1);
  expect(phoneHitsFor(rig, "exit-keep")).toHaveLength(1);
});

it("主扫描有一份花名册读坏时：通知照常发出，但清理（runGcSweep）不执行", async () => {
  const pendingDir = "/tmp/orca-gc-corrupt-test";
  const rmCalls: string[] = [];
  const rig = await bootPatrolRig({
    toml: FAST_TOML,
    terminals: [
      liaisonAt("t-liaison", { project: PROJECT_ID, statusMs: NOW - MIN }),
      claudeAt("t-lead-good", { status: herdrStatus("done", "claude-code"), status_ms: NOW - 30 * MIN, labels: { "orca.role": "lead", "orca.name": "lead-good-gc" } }),
    ],
    screens: { "t-liaison": AGY_WORKING, "t-lead-good": AGY_WORKING },
    prepareScene: (scene) => {
      writeProductRoster(scene, "wg-1965-good01", "t-lead-good");
      const goodName = workGroupRosterDocName("wg-1965-good01");
      const goodDoc = WorkGroupRosterDocSchema.parse(scene.core.base.readDoc(goodName).value);
      scene.core.base.writeDocDirect(goodName, {
        ...goodDoc,
        pendingCleanupDirs: [{ machineCode: "m1", dirPath: pendingDir, agentId: "m1:t-gone", issueNumber: 1 }],
      });
      scene.core.base.writeDocDirect("owg-index", { groups: ["wg-1965-good01", "wg-1965-bad001"] });
      scene.core.base.writeDocDirect(workGroupRosterDocName("wg-1965-bad001"), { broken: true });
      scene.client.execOnMachine = (params) => {
        rmCalls.push(params.argv.join(" "));
        return Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false, timed_out: false, ms: 1 });
      };
    },
  });
  await waitUntil(() => { expect(liaisonHitsFor(rig, "lead-good-gc")).toHaveLength(1); }, "等待好组通知照常发出");
  await waitNextPatrolRound(rig.server);
  await waitNextPatrolRound(rig.server);
  expect(rmCalls.filter((cmd) => cmd.includes(pendingDir))).toEqual([]);
  const goodAfter = WorkGroupRosterDocSchema.parse(rig.scene.core.base.readDoc(workGroupRosterDocName("wg-1965-good01")).value);
  expect(goodAfter.pendingCleanupDirs).toHaveLength(1);
});

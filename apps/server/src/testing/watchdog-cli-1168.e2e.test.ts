// 验收测试：#1168 标准 4 的命令行部分——`orca watchdog status | inspect | feedback | stats` 由统一契约自动生成（ADR 0010），
// 对运行中的后台查到 / 记下的结果与接口一致。真跑 apps/cli/src/bin.ts 子进程（apps 之间不许互相引用，照 #1032
// alerts rotate-vapid 的做法；起一次 node + CLI 要 1～2 秒，放 e2e 档）。HOME / ORCA_HOME / XDG_* 全指到临时目录，
// 交办人凭证写在临时 ORCA_HOME，ORCA_URL 指向测试后台，不碰本机真凭证。接口与命令约定见 watchdog-1168-test-fixture.ts 文件头。
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  NOW, agyAt, bootWatchdog, brief, callWatchdog, claudeAt, herdrStatus, inspectAll, okText, parseFeedback, parseInspect, parseStats,
  parseStatus, stopWatchdogScenes, verdictOf, type InspectOutput, type WatchdogRig,
} from "./watchdog-1168-test-fixture.ts";
import { AGY_QUOTA_BOX } from "./watchdog-screens-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const CLI_BIN = resolve(import.meta.dirname, "../../../cli/src/bin.ts");
const XDG_DIRS = ["config", "data", "state", "cache", "runtime"] as const;

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 隔离的 CLI 运行环境：临时 HOME / ORCA_HOME / XDG_*，交办人凭证指向测试后台。 */
function cliEnv(rig: WatchdogRig): Record<string, string> {
  const home = join(rig.root, "cli-home");
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: rig.server.ownerToken })}\n`, { encoding: "utf8", mode: 0o600 });
  const xdg = Object.fromEntries(XDG_DIRS.map((sub) => {
    const dir = join(rig.root, "cli-xdg", sub);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return [`XDG_${sub.toUpperCase()}_${sub === "runtime" ? "DIR" : "HOME"}`, dir];
  }));
  return { PATH: process.env["PATH"] ?? "", HOME: home, ORCA_HOME: home, ORCA_URL: rig.server.baseUrl, HC_SESSION: "orca-watchdog-1168-isolated", ...xdg };
}

function orca(rig: WatchdogRig, args: readonly string[]): Promise<CliRun> {
  const env = cliEnv(rig);
  return new Promise<CliRun>((done, fail) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { cwd: rig.root, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", fail);
    child.once("exit", (code) => {
      done({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

function okRun(run: CliRun, what: string): string {
  expect(run.exitCode, `${what} 退出码\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0);
  return run.stdout;
}

const verdictsByAddress = (output: InspectOutput) => Object.fromEntries(output.terminals.map((t) => [t.address, brief(t)]));

it("#1168 标准4：orca watchdog status 与 orca watchdog inspect 退出码 0、打印的 JSON 与接口一致——t1 停在 agy 额度框判卡住，t2 健康", async () => {
  const rig = await bootWatchdog({
    terminals: [agyAt("t1", { status: herdrStatus("working", "agy") }), claudeAt("t2")],
    screens: { t1: AGY_QUOTA_BOX, t2: "⏺ Reading files\n> " },
  });
  const statusOut = parseStatus(okRun(await orca(rig, ["watchdog", "status"]), "orca watchdog status"));
  expect(statusOut.stallMinutes).toBe(20);
  const viaCli = parseInspect(okRun(await orca(rig, ["watchdog", "inspect"]), "orca watchdog inspect"));
  expect(brief(verdictOf(viaCli, "t1"))).toEqual({ verdict: "stuck", reasonKind: "quota_prompt", actionKind: "auto_quota_relaunch" });
  expect(verdictOf(viaCli, "t2").verdict).toBe("healthy");
  expect(verdictsByAddress(viaCli), "命令与接口跑的是同一套判定").toEqual(verdictsByAddress(await inspectAll(rig.server)));
});

it("#1168 标准4：orca watchdog feedback 提交 true_stuck / false_positive，orca watchdog stats --window-days 7 查出准确的误报率，与接口 watchdog.stats 一致", async () => {
  const rig = await bootWatchdog({ terminals: [agyAt("t1"), claudeAt("t2")] });
  const feedback = ["watchdog", "feedback", "--terminal-id"] as const;
  const real = parseFeedback(okRun(
    await orca(rig, [...feedback, "m1:t1", "--verdict", "true_stuck", "--reason-kind", "quota_prompt", "--note", "real quota box"]),
    "orca watchdog feedback true_stuck",
  ));
  expect(real.recordedAt).toBe(new Date(NOW).toISOString());
  okRun(await orca(rig, [...feedback, "m1:t2", "--verdict", "false_positive", "--reason-kind", "silent_timeout"]), "orca watchdog feedback false_positive");
  const viaCli = parseStats(okRun(await orca(rig, ["watchdog", "stats", "--window-days", "7"]), "orca watchdog stats"));
  expect(viaCli).toMatchObject({ windowDays: 7, totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1 });
  expect(viaCli.falsePositiveRate).toBeCloseTo(0.5, 6);
  expect(viaCli.byReason).toMatchObject({
    quota_prompt: { totalCount: 1, trueStuckCount: 1, falsePositiveCount: 0 },
    silent_timeout: { totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 },
  });
  expect(parseStats(okText(await callWatchdog(rig.server, "stats"), "watchdog.stats")), "接口查到的与命令一致").toEqual(viaCli);
});

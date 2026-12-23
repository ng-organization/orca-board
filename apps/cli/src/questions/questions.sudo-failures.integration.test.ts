import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { AskpassError, buildAskpassFailure, type AskpassFailureKind } from "./askpass-failure.ts";
import type { CommandOutcome } from "./askpass-process.integration-helper.ts";
import {
  createAskpassSandbox, disposeAskpassSandboxes, type AskpassSandbox, type AskpassSandboxOptions,
} from "./askpass-sandbox.integration-helper.ts";
import type { ClaimDecision } from "./fake-askpass-backend.integration-helper.ts";

const PASSWORD = "假密码-Pa ss$1";
const REASON = "重启服务，读取新配置";
const CHINESE = /\p{Script=Han}/u;

afterEach(disposeAskpassSandboxes);

function createSandbox(options: Partial<AskpassSandboxOptions> = {}): Promise<AskpassSandbox> {
  return createAskpassSandbox({
    password: PASSWORD, decide: () => ({ kind: "approve", password: PASSWORD }), ...options,
  });
}

function describeFailure(outcome: CommandOutcome | undefined): { exitCode: number; detail: string; reason: unknown } {
  if (outcome === undefined || outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome)}`);
  const { exitCode, envelope } = outcome.failure;
  return { exitCode, detail: envelope.error.detail ?? "", reason: envelope.error.params["reason"] };
}

interface UnapprovedCase {
  readonly name: string;
  readonly decision: ClaimDecision;
  readonly kind: AskpassFailureKind;
  readonly reason: string;
  readonly zh: RegExp;
}

const UNAPPROVED_CASES: readonly UnapprovedCase[] = [
  { name: "密码请求被拒绝", decision: { kind: "deny", reason: "rejected" }, kind: "rejected", reason: "rejected", zh: /拒绝/u },
  { name: "密码请求过期", decision: { kind: "deny", reason: "expired" }, kind: "expired", reason: "expired", zh: /60 秒/u },
  { name: "密码请求作废", decision: { kind: "deny", reason: "cancelled" }, kind: "cancelled", reason: "cancelled", zh: CHINESE },
  { name: "后台中途断开", decision: { kind: "drop" }, kind: "connection_lost", reason: "backend_unavailable", zh: /断开/u },
];
const UNAPPROVED_RUNS = UNAPPROVED_CASES.flatMap((unapproved) =>
  (["zh-CN", "en"] as const).map((locale) => ({ ...unapproved, locale })));

/** Which of the eight texts read exactly like this one. Taken from the dictionary, so no case needs another one to run. */
function findSameTexts(detail: string): string[] {
  return UNAPPROVED_RUNS
    .filter(({ kind, locale }) =>
      describeFailure(buildAskpassFailure(new AskpassError(kind), createI18nCliTranslator(locale))).detail === detail)
    .map(({ kind, locale }) => `${kind} ${locale}`);
}

it.each(UNAPPROVED_RUNS)("#1218 验收 5、12：$name，目标命令没跑，退出码非 0，写明原因，不跟别的原因同一句（$locale）", async (
  { decision, kind, reason, zh, locale },
) => {
  const sandbox = await createSandbox({ locale, decide: () => decision });
  const run = await sandbox.run("sudo", ["--reason", REASON, "--", ...sandbox.targetCommand()]);
  const failure = describeFailure(run.outcomes[0]);
  expect(failure.exitCode).not.toBe(0);
  expect(run.code).toBe(failure.exitCode);
  expect(failure.reason).toBe(reason);
  expect(failure.detail).toMatch(locale === "zh-CN" ? zh : /^[^\p{Script=Han}]+$/u);
  expect(findSameTexts(failure.detail)).toEqual([`${kind} ${locale}`]);
  expect(sandbox.starts("target")).toEqual([]);
  const answers = sandbox.events().filter((event) => event.event === "askpass");
  expect(answers.map((answer) => answer.stdoutHex)).toEqual([""]);
  expect(answers[0]?.code).not.toBe(0);
});

it("#1218 验收 6、12：后台没开或连不上时不启动 sudo、不在终端要密码，写明先启动本机看板服务", async () => {
  const breakSocket: Array<(sandbox: AskpassSandbox) => Promise<void>> = [
    async (sandbox) => {
      await sandbox.backend.close();
      await rm(dirname(sandbox.socketPath), { recursive: true });
    },
    async (sandbox) => {
      const parked = `${sandbox.socketPath}.old`;
      await rename(sandbox.socketPath, parked);
      await sandbox.backend.close();
      await rename(parked, sandbox.socketPath);
    },
  ];
  await Promise.all(breakSocket.map(async (breakIt, index) => {
    const locale = index === 0 ? "zh-CN" : "en";
    const sandbox = await createSandbox({ locale });
    await breakIt(sandbox);
    const run = await sandbox.run("sudo", ["--reason", REASON, "--", ...sandbox.targetCommand()]);
    const failure = describeFailure(run.outcomes[0]);
    expect(failure.reason).toBe("backend_unavailable");
    expect(failure.detail).toMatch(locale === "zh-CN" ? /启动.*看板|看板.*启动|orca serve/u : /^(?=.*(?:start|orca serve))[^\p{Script=Han}]+$/iu);
    expect(sandbox.starts("sudo")).toEqual([]);
    expect({ stdout: run.stdout, stderr: run.stderr }).toEqual({ stdout: "", stderr: "" });
  }));
});

it("#1218 验收 8：缺用途、用途为空或超过 500 字、没有命令、想换 sudo 路径的选项都报错，不登记也不启动", async () => {
  const sandbox = await createSandbox();
  const command = sandbox.targetCommand();
  const badArgs = [
    [], ["--", ...command], ["--reason", "", "--", ...command], ["--reason", "长".repeat(501), "--", ...command],
    ["--reason", REASON], ["--reason", REASON, "--"], ["--sudo-path", "/bin/echo", "--reason", REASON, "--", ...command],
  ];
  const run = await (await sandbox.start("sudo", badArgs)).done;
  const failures = run.outcomes.map(describeFailure);
  expect(failures).toHaveLength(badArgs.length);
  expect(failures.filter(({ exitCode, detail }) => exitCode === 0 || !CHINESE.test(detail))).toEqual([]);
  expect({ connections: sandbox.backend.connectionCount(), events: sandbox.events() }).toEqual({ connections: 0, events: [] });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

it.each([
  ["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129],
] as const)("#1218 验收 2、10：收到 %s 时断开后台、转给子进程、删掉目录，不留辅助程序", async (signal, exitCode) => {
  const sandbox = await createSandbox({ decide: () => ({ kind: "hold" }) });
  const running = await sandbox.start("sudo", [["--reason", REASON, "--", ...sandbox.targetCommand()]]);
  await Promise.race([running.done, vi.waitFor(() => { expect(sandbox.backend.claims).toHaveLength(1); }, 4_000)]);
  expect(sandbox.backend.openInitiatorCount()).toBe(1);
  running.kill(signal);
  const run = await running.done;

  expect({ code: run.code, outcomes: run.outcomes }).toEqual({ code: exitCode, outcomes: [{ ok: true, exitCode }] });
  expect(sandbox.events().filter((event) => event.event === "signal")).toEqual([{ event: "signal", signal }]);
  expect(existsSync(dirname(sandbox.starts("sudo")[0]?.askpass?.path ?? "/"))).toBe(false);
  expect(sandbox.starts("target")).toEqual([]);
  const helperPid = sandbox.starts("helper")[0]?.pid ?? process.pid;
  await vi.waitFor(() => {
    expect({ initiators: sandbox.backend.openInitiatorCount(), helper: isAlive(helperPid) }).toEqual({ initiators: 0, helper: false });
  });
});

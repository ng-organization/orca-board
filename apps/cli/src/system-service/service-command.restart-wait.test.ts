import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { CommandExecResult, ServicePlatformAdapter } from "./service-platform.ts";

type Platform = "linux" | "darwin";
type Lang = "zh-CN" | "en";
type Scenario =
  | { readonly kind: "healthy_after"; readonly ms: number }
  | { readonly kind: "never_healthy" }
  | { readonly kind: "fails_at_start" }
  | { readonly kind: "exits_after"; readonly ms: number };

const PLATFORMS: readonly Platform[] = ["linux", "darwin"];
const LANGS: readonly Lang[] = ["zh-CN", "en"];
const ENTRY = "/opt/orca/server/index.js";
const SERVICE_NAME = "orca-761";
const EXIT_CODE = 78;
// 假时钟兜底：超过 30 分钟仍在等就让 sleep 失败，避免实现无限等待时整组测试卡死。
const HANG_GUARD_MS = 30 * 60_000;
const SLOW_START: Scenario = { kind: "healthy_after", ms: 25_000 };
const NEVER_HEALTHY: Scenario = { kind: "never_healthy" };
const FAILS_AT_START: Scenario = { kind: "fails_at_start" };
const EXITS_AFTER_START: Scenario = { kind: "exits_after", ms: 1_000 };
const TIMEOUT_500 = ["--timeout-ms", "500"] as const;

const STILL_STARTING: Readonly<Record<Lang, RegExp>> = {
  "zh-CN": /仍在启动|启动中|尚未就绪|还在启动|正在启动|仍在运行|尚未通过/u,
  en: /still (starting|launching|booting|initializing|coming up|running|alive)|starting up|not (yet )?(ready|healthy)|has not (yet )?(passed|become healthy)|yet to pass/iu,
};
const MENTIONS_EXIT: Readonly<Record<Lang, RegExp>> = { "zh-CN": /退出/u, en: /exit/iu };
const CLAIMS_EXITED: Readonly<Record<Lang, RegExp>> = {
  "zh-CN": /已退出|退出码|退出状态/u,
  en: /has exited|exited with|exit (code|status)/iu,
};
const NEXT_STEP_HINT = /orca service status|--timeout-ms/u;
const CJK = /[一-鿿]/u;
const CJK_ASCII_WITHOUT_SPACE = /[一-鿿][A-Za-z0-9]|[A-Za-z0-9][一-鿿]/u;
const UNFILLED_PLACEHOLDER = /\{[A-Za-z_]\w*\}/u;

const OK_RUN: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
const printed = (stdout: string): CommandExecResult => ({ ...OK_RUN, stdout });

function memoryFileOps() {
  const files = new Map<string, string>([[ENTRY, ""]]);
  return {
    writeFileAtomic: (filePath: string, content: string) => { files.set(filePath, content); return Promise.resolve(); },
    readFileIfExists: (filePath: string) => Promise.resolve(files.get(filePath) ?? null),
    removeFileIfExists: (filePath: string) => Promise.resolve(files.delete(filePath)),
    fileExists: (filePath: string) => Promise.resolve(files.has(filePath)),
  };
}

function healthResponse(pid: number | null): Promise<Response> {
  if (pid === null) return Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1"));
  const body = { ok: true, shuttingDown: false, pid, startedAt: "2026-12-18T08:00:00.000Z", contractVersion: "test-v1" };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}

function createFakeServiceHost(platform: Platform) {
  const origin = 1_700_000_000_000;
  let now = origin;
  let scenario: Scenario = { kind: "healthy_after", ms: 0 };
  let lastPid = platform === "linux" ? 1000 : 2000;
  let proc: { readonly pid: number; readonly startedMs: number } | null = null;
  const exited = (): boolean =>
    proc !== null && (scenario.kind === "fails_at_start" || (scenario.kind === "exits_after" && now - proc.startedMs >= scenario.ms));
  const alivePid = (): number | null => (proc !== null && !exited() ? proc.pid : null);
  const healthyPid = (): number | null =>
    scenario.kind === "healthy_after" && proc !== null && now - proc.startedMs >= scenario.ms ? proc.pid : null;
  const systemdState = (): string => {
    const pid = alivePid();
    if (pid !== null) return `ActiveState=active\nSubState=running\nMainPID=${String(pid)}\nExecMainStatus=0`;
    if (!exited()) return "ActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainStatus=0";
    // 起不来：systemd 记为 failed；跑了一会儿又退出：Restart=on-failure 下处于 auto-restart。
    const state = scenario.kind === "fails_at_start" ? "ActiveState=failed\nSubState=failed" : "ActiveState=activating\nSubState=auto-restart";
    return `${state}\nMainPID=0\nExecMainStatus=${String(EXIT_CODE)}`;
  };
  const launchdPrint = (): CommandExecResult => {
    if (proc === null) return { ...OK_RUN, exitCode: 113, stderr: "Could not find service" };
    const pid = alivePid();
    if (pid !== null) return printed(`\tstate = running\n\tpid = ${String(pid)}\n\tlast exit code = (never exited)\n`);
    return printed(`\tstate = not running\n\tlast exit code = ${String(EXIT_CODE)}\n`);
  };
  const spawnOrStop = (sub: string | undefined): void => {
    if (sub === "start" || sub === "restart" || sub === "bootstrap") {
      lastPid += 1;
      proc = { pid: lastPid, startedMs: now };
    }
    if (sub === "disable" || sub === "bootout") proc = null;
  };
  const onCommand = (bin: string, args: readonly string[]): CommandExecResult => {
    if (bin === "loginctl") return printed("Linger=yes\n");
    const sub = bin === "systemctl" ? args[1] : args[0];
    if (sub === "show") return printed(`LoadState=loaded\n${systemdState()}\nUnitFileState=enabled\n`);
    if (sub === "print") return args[1] === "gui/501" ? printed("domain ok\n") : launchdPrint();
    spawnOrStop(sub);
    return OK_RUN;
  };
  const adapter: ServicePlatformAdapter = {
    platform,
    execPath: platform === "darwin" ? "/opt/homebrew/bin/node" : "/usr/bin/node",
    getUid: () => 501,
    runCommand: (bin, args) => Promise.resolve(onCommand(bin, args)),
    ...memoryFileOps(),
    fetchImpl: () => healthResponse(healthyPid()),
    sleep: (ms) => {
      now += ms;
      if (now - origin > HANG_GUARD_MS) return Promise.reject(new Error("fake clock passed hang guard"));
      return new Promise<void>((resolve) => { setImmediate(resolve); });
    },
    nowMs: () => now,
  };
  return { platform, adapter, setScenario: (next: Scenario) => { scenario = next; } };
}

type FakeServiceHost = ReturnType<typeof createFakeServiceHost>;

async function runService(host: FakeServiceHost, args: readonly string[], lang: Lang) {
  let stdout = "";
  let stderr = "";
  const homeDir = host.platform === "linux" ? "/home/alice" : "/Users/alice";
  const deps = createDefaultCliDeps({
    env: { ORCA_LANG: lang, ORCA_SERVER_ENTRY: ENTRY, ORCA_HOME: `/tmp/orca-761-${host.platform}` },
    homeDir,
    realHomeDir: homeDir,
    writeStdout: (t) => { stdout += t; },
    writeStderr: (t) => { stderr += t; },
    readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    serviceAdapter: host.adapter,
  });
  const startedMs = host.adapter.nowMs();
  const exitCode = await runOrcaCli(["service", ...args, "--name", SERVICE_NAME], deps);
  return { exitCode, stdout, stderr, elapsedMs: host.adapter.nowMs() - startedMs };
}

async function restartUnder(platform: Platform, scenario: Scenario, lang: Lang, extraArgs: readonly string[] = []) {
  const host = createFakeServiceHost(platform);
  const install = await runService(host, ["install"], "en");
  expect(install.exitCode, install.stderr).toBe(CLI_EXIT_CODES.OK);
  const installed = parseJson(install.stdout, z.object({ pid: z.number(), logDir: z.string() }));
  host.setScenario(scenario);
  const run = await runService(host, ["restart", ...extraArgs], lang);
  return { ...run, installedPid: installed.pid, logDir: installed.logDir };
}

async function installUnder(platform: Platform, scenario: Scenario, lang: Lang) {
  const host = createFakeServiceHost(platform);
  const status = await runService(host, ["status"], "en");
  const { logDir } = parseJson(status.stdout, z.object({ logDir: z.string() }));
  host.setScenario(scenario);
  return { ...(await runService(host, ["install"], lang)), logDir };
}

const FailureSchema = z.object({
  error: z.object({
    message: z.string(),
    detailKey: z.string().optional(),
    detail: z.string().optional(),
    aiHintText: z.string(),
    params: z.looseObject({ logDir: z.string() }),
  }),
});

function readFailure(stderr: string) {
  const { error } = parseJson(stderr, FailureSchema);
  return { ...error, text: [error.message, error.detail ?? "", error.aiHintText].join("\n") };
}

it.each(PLATFORMS)("AC2: %s 不传 --timeout-ms 时新进程存活、/health 25 秒后才通过，restart 继续等待并返回新 PID；显式 --timeout-ms 500 仍严格在约 500ms 停止", async (platform) => {
  const capped = await restartUnder(platform, SLOW_START, "en", TIMEOUT_500);
  const run = await restartUnder(platform, SLOW_START, "en");

  expect(capped.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
  expect(capped.elapsedMs).toBeGreaterThanOrEqual(500);
  expect(capped.elapsedMs).toBeLessThanOrEqual(1_000);
  expect(run.exitCode, run.stderr).toBe(CLI_EXIT_CODES.OK);
  expect(parseJson(run.stdout, z.object({ previousPid: z.number(), pid: z.number() }))).toEqual({
    previousPid: run.installedPid,
    pid: run.installedPid + 1,
  });
  expect(run.elapsedMs).toBeGreaterThanOrEqual(25_000);
});

const EXITED_CASES = [
  { platform: "linux", action: "restart", label: "启动即失败（failed/failed）", scenario: FAILS_AT_START },
  { platform: "linux", action: "restart", label: "新 PID 运行后退出", scenario: EXITS_AFTER_START },
  { platform: "darwin", action: "restart", label: "启动即失败（not running）", scenario: FAILS_AT_START },
  { platform: "darwin", action: "restart", label: "新 PID 运行后退出", scenario: EXITS_AFTER_START },
  { platform: "linux", action: "install", label: "启动即失败（failed/failed）", scenario: FAILS_AT_START },
  { platform: "darwin", action: "install", label: "新 PID 运行后退出", scenario: EXITS_AFTER_START },
] as const;

it.each(EXITED_CASES)("AC3: $platform $action $label 时快速失败、报已退出与退出码并指向诊断日志", async ({ platform, action, scenario }) => {
  for (const lang of LANGS) {
    const run = action === "restart" ? await restartUnder(platform, scenario, lang) : await installUnder(platform, scenario, lang);
    const failure = readFailure(run.stderr);

    expect(run.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
    expect(run.elapsedMs, `${lang}: 已退出仍空等`).toBeLessThan(3_000);
    expect(failure.params.logDir).toBe(run.logDir);
    expect(failure.text).toContain(run.logDir);
    expect(failure.text).toMatch(MENTIONS_EXIT[lang]);
    expect(failure.text).toContain(String(EXIT_CODE));
    expect(failure.text).not.toMatch(STILL_STARTING[lang]);
  }
});

const STILL_STARTING_CASES = PLATFORMS.flatMap((platform) => [
  { platform, mode: "显式 --timeout-ms 500", args: TIMEOUT_500, minElapsedMs: 500, maxElapsedMs: 1_000 },
  { platform, mode: "默认上限", args: [], minElapsedMs: 25_000, maxElapsedMs: HANG_GUARD_MS },
]);

it.each(STILL_STARTING_CASES)("AC4: $platform $mode 下新进程存活但一直未通过 /health，超时报仍在启动中并给出后续提示", async (c) => {
  for (const lang of LANGS) {
    const run = await restartUnder(c.platform, NEVER_HEALTHY, lang, c.args);
    const failure = readFailure(run.stderr);

    expect(run.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
    expect(run.elapsedMs).toBeGreaterThanOrEqual(c.minElapsedMs);
    expect(run.elapsedMs).toBeLessThanOrEqual(c.maxElapsedMs);
    expect(failure.params.logDir).toBe(run.logDir);
    expect(failure.text).toContain(run.logDir);
    expect(failure.text, `${lang}: 未说明仍在启动中`).toMatch(STILL_STARTING[lang]);
    expect(failure.text, `${lang}: 不能说成已退出`).not.toMatch(CLAIMS_EXITED[lang]);
    expect(failure.text, `${lang}: 缺少接着等或去哪看的提示`).toMatch(NEXT_STEP_HINT);
  }
});

it.each(PLATFORMS)("AC4: %s 仍在启动中与已退出两种报错的文案和结构明显不同", async (platform) => {
  for (const lang of LANGS) {
    const starting = readFailure((await restartUnder(platform, NEVER_HEALTHY, lang, TIMEOUT_500)).stderr);
    const exited = readFailure((await restartUnder(platform, FAILS_AT_START, lang, TIMEOUT_500)).stderr);

    expect([starting.detailKey, starting.detail]).not.toEqual([exited.detailKey, exited.detail]);
    expect(starting.text).toMatch(STILL_STARTING[lang]);
    expect(exited.text).not.toMatch(STILL_STARTING[lang]);
    expect(exited.text).toMatch(CLAIMS_EXITED[lang]);
    expect(starting.text).not.toMatch(CLAIMS_EXITED[lang]);
  }
});

it.each(PLATFORMS)("AC5: %s 已退出与仍在启动中两类报错中英成对、无未替换占位符且中文符合界面文字规范", async (platform) => {
  for (const [scenario, meaning] of [[FAILS_AT_START, CLAIMS_EXITED], [NEVER_HEALTHY, STILL_STARTING]] as const) {
    const [zh, en] = await Promise.all(
      LANGS.map(async (lang) => readFailure((await restartUnder(platform, scenario, lang, TIMEOUT_500)).stderr)),
    );
    if (zh === undefined || en === undefined) throw new Error("expected both locales");

    expect(zh.detailKey).toBeDefined();
    expect(zh.detailKey).toBe(en.detailKey);
    expect(zh.text).toMatch(meaning["zh-CN"]);
    expect(en.text).toMatch(meaning.en);
    expect(zh.detail ?? "").toMatch(CJK);
    expect(en.detail ?? "").not.toMatch(CJK);
    expect(zh.text).not.toMatch(UNFILLED_PLACEHOLDER);
    expect(en.text).not.toMatch(UNFILLED_PLACEHOLDER);
    expect(zh.text, "中文文案不用「它」指代程序").not.toContain("它");
    expect(zh.text, "中文与英文、数字之间要留半角空格").not.toMatch(CJK_ASCII_WITHOUT_SPACE);
  }
});

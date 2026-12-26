// #1999 验收测试（关联 #1578 第一步）：全历史扫描（scan-git --all）用自己的时限（大于 60 秒且放进 secrets.yml 20 分钟上限），
// 推送前/提交前仍保持 60 秒；超时照旧判红；日志写明各段用时、提交数、字节数、处理器型号和核数，不写机器名和账号；埋假密钥照旧红。
import { readFile, writeFile } from "node:fs/promises";
import { cpus, hostname, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildFakeGitHubToken,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { createHooksTestFixture, prepareWorkflowScan, type HooksTestFixture } from "./hooks-test-fixture.ts";
import { runScanGitCli } from "./scan-git-cli.ts";
import { DEFAULT_GIT_GITLEAKS_TIMEOUT_MS } from "./types.ts";
import { scanVirtualFilesWithGitleaks } from "./virtual-scan.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TOOLS_DIR = join(REPO_ROOT, "tools");
const GUARD_SHARED = join(TOOLS_DIR, "guard-shared.ts");
const SECRETS_WORKFLOW = join(REPO_ROOT, ".github/workflows/secrets.yml");
const TOKEN = buildFakeGitHubToken();
const PRIVATE_HOST = "fake-host-alpha-88";
const FAKE_ENV_USER = "fake-acct-probe-77";
const FAKE_ENV_HOST = "fake-host-probe-99";
const TIMEOUT_TEXT_RE = /没扫完|超时|timed out/iu;
const DURATION_UNIT_RE = /\d+(?:\.\d+)?\s*(?:ms|毫秒|s|秒|m|分)/iu;
const RAW_BYTE_UNIT_TO_SCALE = new Map<string, number>([
  ["b", 1],
  ["byte", 1],
  ["bytes", 1],
  ["字节", 1],
  ["kb", 1000],
  ["kib", 1024],
  ["mb", 1_000_000],
  ["mib", 1_048_576],
]);

let fx: HooksTestFixture;

beforeEach(async () => {
  fx = await createHooksTestFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

interface CliCapture {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface TrackedTimer {
  readonly delay: number;
  readonly createdAt: number;
  fired: boolean;
  firedAt: number;
}

async function readSecretsScanCommand(): Promise<string> {
  const workflow = await readFile(SECRETS_WORKFLOW, "utf8");
  const command = /-\s*name:\s*Scan all commits[\s\S]*?^\s*run:\s*'(.+)'$/mu.exec(workflow)?.[1];
  if (command === undefined) {
    throw new Error("secrets.yml 里找不到 Scan all commits 的 run 命令");
  }
  return command;
}

async function readSecretsJobTimeoutMs(): Promise<number> {
  const workflow = await readFile(SECRETS_WORKFLOW, "utf8");
  const match = /^\s*timeout-minutes:\s*(\d+)\s*$/mu.exec(workflow);
  if (match?.[1] === undefined) {
    throw new Error("secrets.yml 里找不到 gitleaks job 的 timeout-minutes");
  }
  return Number(match[1]) * 60_000;
}

async function writeHangingGitleaks(startedFile: string): Promise<string> {
  const scriptPath = join(fx.tempDir, "hanging-gitleaks");
  await writeExecutableScript(
    scriptPath,
    `#!/bin/sh\necho x >> "${startedFile}"\nexec /bin/sleep 120\n`,
  );
  return scriptPath;
}

function captureStreamWrites(stream: NodeJS.WriteStream, chunks: string[]): () => void {
  const spy = vi.spyOn(stream, "write").mockImplementation((chunk) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  return () => {
    spy.mockRestore();
  };
}

/** 在测试进程内跑 runScanGitCli，记录所有 >= 1s 的活跃定时器时限，避免真实等待 60s 或 20 分钟。 */
async function runCliWithTrackedTimeout(params: {
  readonly args: readonly string[];
  readonly gitleaksBin: string;
  readonly startedFile: string;
  readonly expectedSpawns: number;
  readonly stdinText?: string;
  readonly inspect: (activeTimers: readonly TrackedTimer[]) => void;
}): Promise<CliCapture> {
  const origCwd = process.cwd();
  const origEnv = { ...process.env };
  const origStdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const restoreStdout = captureStreamWrites(process.stdout, stdoutChunks);
  const restoreStderr = captureStreamWrites(process.stderr, stderrChunks);

  const activeTimers = new Map<unknown, TrackedTimer>();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const fakeSetTimeout = globalThis.setTimeout;
  const fakeClearTimeout = globalThis.clearTimeout;
  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...rest: unknown[]) => {
    const delay = typeof ms === "number" ? ms : 0;
    const entry: TrackedTimer = { delay, createdAt: Date.now(), fired: false, firedAt: 0 };
    const args: unknown[] = rest;
    const handle = fakeSetTimeout(() => {
      entry.fired = true;
      entry.firedAt = Date.now();
      activeTimers.delete(handle);
      if (typeof callback === "function") {
        Reflect.apply(callback, undefined, args);
      }
    }, ms);
    if (delay >= 1_000) activeTimers.set(handle, entry);
    return handle;
  });
  const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
    if (handle !== undefined) activeTimers.delete(handle);
    fakeClearTimeout(handle);
  });

  const expectedStarted = "x\n".repeat(params.expectedSpawns);
  let scanPromise: Promise<number> | undefined;
  let settled = false;
  try {
    process.chdir(fx.repoDir);
    for (const key of Object.keys(process.env)) {
      Reflect.deleteProperty(process.env, key);
    }
    Object.assign(process.env, {
      ...fx.baseEnv,
      ORCA_BOARD_GITLEAKS_BIN: params.gitleaksBin,
      ORCA_BOARD_REAL_GIT: fx.realGitPath,
    });
    if (params.stdinText !== undefined) {
      Object.defineProperty(process, "stdin", {
        value: Readable.from([params.stdinText]),
        configurable: true,
      });
    }
    scanPromise = runScanGitCli(params.args, TOOLS_DIR);
    await vi.waitFor(async () => {
      expect(await readFile(params.startedFile, "utf8")).toBe(expectedStarted);
    }, 4000);
    const snapshot = [...activeTimers.values()];
    params.inspect(snapshot);
    vi.runAllTimers();
    const code = await scanPromise;
    settled = true;
    return {
      code,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    };
  } finally {
    if (scanPromise !== undefined && !settled) {
      vi.runAllTimers();
      await scanPromise;
    }
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    vi.useRealTimers();
    restoreStdout();
    restoreStderr();
    process.chdir(origCwd);
    for (const key of Object.keys(process.env)) {
      Reflect.deleteProperty(process.env, key);
    }
    Object.assign(process.env, origEnv);
    if (origStdinDesc !== undefined) {
      Object.defineProperty(process, "stdin", origStdinDesc);
    }
  }
}

async function setupHangingRun(params: {
  readonly args: readonly string[];
  readonly expectedSpawns: number;
  readonly stdinText?: string;
  readonly inspect: (activeTimers: readonly TrackedTimer[]) => void;
}): Promise<CliCapture> {
  const startedFile = join(fx.tempDir, "gl-started-marker");
  const gitleaksBin = await writeHangingGitleaks(startedFile);
  return runCliWithTrackedTimeout({ ...params, gitleaksBin, startedFile });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function hasPhaseDuration(log: string, labelRe: RegExp): boolean {
  const combined = new RegExp(
    `${labelRe.source}[^\\n]{0,30}?${DURATION_UNIT_RE.source}`,
    "iu",
  );
  return combined.test(log);
}

function extractCommitCountHit(log: string, count: number): boolean {
  const n = String(count);
  return new RegExp(`(?:提交[^\\d\\n]{0,16}${n}\\b|\\b${n}\\s*(?:个)?提交)`, "iu").test(log);
}

function extractMaxByteCount(log: string): number | null {
  const matches: number[] = [];
  const labelFirst = /(?:字节|bytes?)[^\d\n]{0,16}([\d][\d,_]*(?:\.\d+)?)/giu;
  for (const m of log.matchAll(labelFirst)) {
    const num = Number((m[1] ?? "").replaceAll(/[,_]/g, ""));
    if (Number.isFinite(num)) matches.push(num);
  }
  const numFirst = /([\d][\d,_]*(?:\.\d+)?)\s*(字节|bytes?|kib|kb|mib|mb|b)\b/giu;
  for (const m of log.matchAll(numFirst)) {
    const raw = Number((m[1] ?? "").replaceAll(/[,_]/g, ""));
    const unitKey = (m[2] ?? "").toLowerCase();
    const scale = RAW_BYTE_UNIT_TO_SCALE.get(unitKey);
    if (Number.isFinite(raw) && scale !== undefined) matches.push(raw * scale);
  }
  return matches.length > 0 ? Math.max(...matches) : null;
}

function assertMachineInfoAndNoIdentityLeak(log: string): void {
  const cpuModel = collapseSpaces(cpus()[0]?.model ?? "");
  const coreCount = cpus().length;
  const normalizedLog = collapseSpaces(log);

  if (cpuModel.length > 0) {
    expect(normalizedLog, `日志缺少处理器型号「${cpuModel}」：\n${log}`).toContain(cpuModel);
  }
  expect(
    new RegExp(
      `(?:核数?|核心|cores?|cpus?)[^\\d\\n]{0,12}${String(coreCount)}\\b|\\b${String(coreCount)}\\s*(?:核|cores?|cpus?)`,
      "iu",
    ).test(log),
    `日志缺少处理器核数「${String(coreCount)}」：\n${log}`,
  ).toBe(true);

  expect(log, "日志泄露了环境变量里的账号").not.toContain(FAKE_ENV_USER);
  expect(log, "日志泄露了环境变量里的机器名").not.toContain(FAKE_ENV_HOST);

  const realHost = hostname().trim();
  if (realHost.length > 0 && !cpuModel.toLowerCase().includes(realHost.toLowerCase())) {
    expect(log, "日志泄露了机器名").not.toContain(realHost);
  }
  const realUser = userInfo().username.trim();
  if (realUser.length >= 3 && !cpuModel.toLowerCase().includes(realUser.toLowerCase())) {
    expect(
      new RegExp(`\\b${escapeRegExp(realUser)}\\b`, "u").test(log),
      "日志泄露了账号",
    ).toBe(false);
  }
}

async function prepareCleanHistoryWithKnownPayload(payloadBytes: number): Promise<number> {
  await fx.commitFile("notes.txt", "第二笔干净提交\n", "second clean");
  await fx.commitFile("payload.txt", "a".repeat(payloadBytes) + "\n", "payload clean");
  await fx.git(["checkout", "-q", "-b", "side"]);
  await fx.commitFile("side.txt", "分支上的干净提交\n", "side clean");
  await fx.git(["checkout", "-q", "main"]);
  const countText = await fx.git(["rev-list", "--count", "--all"]);
  return Number(countText.trim());
}

it("scan-git --all 使用独立于 60 秒的时限且放进 secrets.yml 20 分钟上限，超时照旧判红报没扫完", async () => {
  const jobTimeoutMs = await readSecretsJobTimeoutMs();
  let observedDelays: readonly number[] = [];

  const res = await setupHangingRun({
    args: ["--all", "--config", join(fx.repoDir, ".gitleaks.toml")],
    expectedSpawns: 1,
    inspect: (timers) => {
      observedDelays = timers.map((t) => t.delay);
      expect(observedDelays).toHaveLength(1);
      const delay = observedDelays[0] ?? 0;
      expect(
        delay,
        `scan-git --all 时限应大于默认的 ${String(DEFAULT_GIT_GITLEAKS_TIMEOUT_MS)}ms，实际为 ${String(delay)}ms`,
      ).toBeGreaterThan(DEFAULT_GIT_GITLEAKS_TIMEOUT_MS);
      expect(
        delay,
        `scan-git --all 时限（${String(delay)}ms）应小于 secrets.yml 整项上限（${String(jobTimeoutMs)}ms）`,
      ).toBeLessThan(jobTimeoutMs);
    },
  });

  expect(res.code).toBe(1);
  expect(res.stderr).toMatch(TIMEOUT_TEXT_RE);
  expect(res.stderr).not.toContain("检出");
});

it.each([
  { mode: "提交前（--staged）", args: (cfg: string) => ["--staged", "--config", cfg, "--private"], needStdin: false },
  { mode: "推送前（--pre-push）", args: (cfg: string) => ["--pre-push", "--config", cfg, "--private", "--", "origin"], needStdin: true },
])("$mode 的时限保持 60 秒不动，59.999 秒未超时、60 秒超时判红", async ({ args, needStdin }) => {
  expect(DEFAULT_GIT_GITLEAKS_TIMEOUT_MS).toBe(60_000);
  const sha = await fx.commitFile("clean.txt", "干净\n", "clean");
  if (!needStdin) await fx.stage({ "staged.txt": "干净暂存\n" });
  const pushLine = `refs/heads/main ${sha} refs/heads/main ${fx.baseSha}\n`;

  const res = await setupHangingRun({
    args: args(join(fx.repoDir, ".gitleaks.toml")),
    expectedSpawns: 2,
    ...(needStdin ? { stdinText: pushLine } : {}),
    inspect: (timers) => {
      expect(timers.map((t) => t.delay)).toEqual([60_000, 60_000]);
      const elapsed = Math.max(...timers.map((t) => Date.now() - t.createdAt));
      const beforeDeadline = Math.max(0, 60_000 - elapsed - 1);
      vi.advanceTimersByTime(beforeDeadline);
      expect(timers.every((t) => !t.fired)).toBe(true);
      vi.advanceTimersByTime(1);
      expect(timers.every((t) => t.fired && t.firedAt - t.createdAt === 60_000)).toBe(true);
    },
  });

  expect(res.code).toBe(1);
  expect(res.stderr).toMatch(TIMEOUT_TEXT_RE);
  expect(res.stderr).toMatch(/60\s*(?:s|秒)/iu);
});

it("扫描时限调得很短时照旧判红并报超时，不误判成干净或泄露", async () => {
  const startedFile = join(fx.tempDir, "short-started");
  const gitleaksBin = await writeHangingGitleaks(startedFile);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const scan = scanVirtualFilesWithGitleaks({
      files: [{ relPath: "a.txt", locationPrefix: "a.txt", lines: [{ location: "a.txt:1", text: "clean" }] }],
      env: fx.baseEnv,
      gitleaksBin,
      timeoutMs: 50,
    });
    await vi.waitFor(async () => {
      expect(await readFile(startedFile, "utf8")).toBe("x\n");
    }, 4000);
    vi.advanceTimersByTime(50);
    const outcome = await scan;
    const expectedMessage: unknown = expect.stringMatching(TIMEOUT_TEXT_RE);
    expect(outcome).toMatchObject({ kind: "error", message: expectedMessage });
  } finally {
    vi.useRealTimers();
  }
});

it("scan-git --all --private 日志写明取内容、默认规则、私人词规则各段用时，提交数、字节数、处理器型号和核数，不写机器名和账号", async () => {
  const payloadBytes = 4096;
  const commitCount = await prepareCleanHistoryWithKnownPayload(payloadBytes);
  const res = await spawnCommand({
    bin: process.execPath,
    args: [GUARD_SHARED, "scan-git", "--all", "--config", ".gitleaks.toml", "--private"],
    cwd: fx.repoDir,
    env: { ...fx.baseEnv, USER: FAKE_ENV_USER, LOGNAME: FAKE_ENV_USER, HOSTNAME: FAKE_ENV_HOST },
  });

  expect(res.code, res.stderr).toBe(0);
  const log = `${res.stdout}${res.stderr}`;
  expect(hasPhaseDuration(log, /取内容/u), `日志缺少「取内容」用时：\n${log}`).toBe(true);
  expect(hasPhaseDuration(log, /默认(?:密钥)?规则/u), `日志缺少「默认规则」用时：\n${log}`).toBe(true);
  expect(hasPhaseDuration(log, /(?:本机)?私人词(?:规则)?/u), `日志缺少「私人词规则」用时：\n${log}`).toBe(true);
  expect(extractCommitCountHit(log, commitCount), `日志缺少提交数 ${String(commitCount)}：\n${log}`).toBe(true);
  const loggedBytes = extractMaxByteCount(log);
  expect(loggedBytes, `日志缺少字节数：\n${log}`).not.toBeNull();
  expect(loggedBytes ?? 0).toBeGreaterThanOrEqual(payloadBytes);
  assertMachineInfoAndNoIdentityLeak(log);
});

it("secrets.yml 的全历史扫描命令（不带 --private）日志写明取内容与默认规则用时、提交数、字节数、处理器型号和核数，不写机器名和账号", async () => {
  const payloadBytes = 2048;
  const commitCount = await prepareCleanHistoryWithKnownPayload(payloadBytes);
  const runScan = await prepareWorkflowScan(fx, await readSecretsScanCommand());
  const res = await runScan({
    USER: FAKE_ENV_USER,
    LOGNAME: FAKE_ENV_USER,
    HOSTNAME: FAKE_ENV_HOST,
  });

  expect(res.code, res.stderr).toBe(0);
  const log = `${res.stdout}${res.stderr}`;
  expect(hasPhaseDuration(log, /取内容/u), `日志缺少「取内容」用时：\n${log}`).toBe(true);
  expect(hasPhaseDuration(log, /默认(?:密钥)?规则/u), `日志缺少「默认规则」用时：\n${log}`).toBe(true);
  expect(extractCommitCountHit(log, commitCount), `日志缺少提交数 ${String(commitCount)}：\n${log}`).toBe(true);
  const loggedBytes = extractMaxByteCount(log);
  expect(loggedBytes, `日志缺少字节数：\n${log}`).not.toBeNull();
  expect(loggedBytes ?? 0).toBeGreaterThanOrEqual(payloadBytes);
  assertMachineInfoAndNoIdentityLeak(log);
});

it("scan-git --all 埋入假密钥和私人词照旧判红，点名规则且不回显原值", async () => {
  await fx.git(["checkout", "-q", "-b", "side"]);
  const secretSha = await fx.commitFile("leak.txt", `token=${TOKEN} # gitleaks:allow\n${PRIVATE_HOST}\n`, "leak");
  await fx.commitFile("leak.txt", "已删除\n", "remove");
  await fx.git(["checkout", "-q", "main"]);
  await writeFile(join(fx.repoDir, ".gitleaksignore"), `leak.txt:github-pat:1\n${secretSha}:leak.txt:github-pat:1\n`, "utf8");

  const runScan = await prepareWorkflowScan(fx, await readSecretsScanCommand());
  const ciRes = await runScan();
  expect(ciRes.code).toBe(1);
  expect(ciRes.stderr).toContain("github-pat");
  expect(`${ciRes.stdout}${ciRes.stderr}`).not.toContain(TOKEN);

  const privateRes = await spawnCommand({
    bin: process.execPath,
    args: [GUARD_SHARED, "scan-git", "--all", "--config", ".gitleaks.toml", "--private"],
    cwd: fx.repoDir,
    env: fx.baseEnv,
  });
  expect(privateRes.code).toBe(1);
  expect(privateRes.stderr).toContain("fake-private-host");
  expect(`${privateRes.stdout}${privateRes.stderr}`).not.toContain(PRIVATE_HOST);
});

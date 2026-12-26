import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HELPER_SCRIPT = resolve(import.meta.dirname, "../../ci-guards/checksum/download-with-retry.sh");
const SHADOWED_CMDS = /^(?:curl|sleep)$/u;

type FakeCurlStep =
  | {
      readonly httpCode: string;
      readonly exitCode: number;
      readonly body?: string;
      readonly stderrHex?: string;
      readonly transfer?: { readonly seconds: number; readonly bytesPerSecond: number };
    };

interface HelperResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputPath: string;
  readonly curlCount: number;
  readonly sleepArgs: readonly string[];
  readonly leftoverEntries: readonly string[];
}

const FAKE_CURL_SCRIPT = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const [cfgPath, ...args] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const idx = Number(readFileSync(cfg.statePath, "utf8").trim() || "0");
writeFileSync(cfg.statePath, String(idx + 1));
appendFileSync(cfg.curlLogPath, String(idx + 1) + "\n");

let outFile = null;
let hasWriteOut = false;
const limits = {};
const limitNames = new Map([
  ["-m", "maxTime"],
  ["--max-time", "maxTime"],
  ["-y", "speedTime"],
  ["--speed-time", "speedTime"],
  ["-Y", "speedLimit"],
  ["--speed-limit", "speedLimit"],
]);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "-o" || arg === "--output") {
    outFile = args[i + 1] ?? null;
    i += 1;
  } else if (arg === "-w" || arg === "--write-out") {
    hasWriteOut = true;
    i += 1;
  } else {
    const [flag, inlineValue] = arg.split("=", 2);
    const limitName = limitNames.get(flag);
    if (limitName !== undefined) {
      limits[limitName] = Number(inlineValue ?? args[++i]);
    }
  }
}

const step = cfg.steps[Math.min(idx, cfg.steps.length - 1)];
if (step.transfer !== undefined) {
  const { seconds, bytesPerSecond } = step.transfer;
  const watchesSpeed = limits.speedTime !== undefined || limits.speedLimit !== undefined;
  const tooSlow = watchesSpeed && bytesPerSecond < (limits.speedLimit ?? 1);
  const cutoff = Math.min(limits.maxTime ?? Infinity, tooSlow ? (limits.speedTime ?? 30) : Infinity);
  writeFileSync(cfg.clockPath, String(Math.ceil(Math.min(cutoff, seconds))));
  if (cutoff < seconds) {
    process.stderr.write("curl: (28) Operation timed out\n");
    if (hasWriteOut) process.stdout.write("200");
    process.exit(28);
  }
}
if (typeof step.body === "string" && outFile !== null) {
  writeFileSync(outFile, step.body, "utf8");
}
if (typeof step.stderrHex === "string") {
  process.stderr.write(Buffer.from(step.stderrHex, "hex"));
}
if (hasWriteOut) {
  process.stdout.write(step.httpCode);
}
process.exit(step.exitCode);
`;

const FAKE_SLEEP_SCRIPT = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";

const [logPath, clockPath, secondsPerSleep, ...args] = process.argv.slice(2);
appendFileSync(logPath, args.join(" ") + "\n");
writeFileSync(clockPath, secondsPerSleep);
process.exit(0);
`;

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return [];
    throw err;
  }
}

function createBaseBin(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const seen = new Set<string>();
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (entry.length === 0) continue;
    for (const name of safeReaddir(entry)) {
      if (seen.has(name) || SHADOWED_CMDS.test(name)) continue;
      const full = join(entry, name);
      if (!isExecutableFile(full)) continue;
      seen.add(name);
      symlinkSync(full, join(dir, name));
    }
  }
}

function spawnBash(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("bash", ["-c", command, "_", ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

let sandboxRoot = "";
let baseBinDir = "";
let curlShimPath = "";
let sleepShimPath = "";
let caseSeq = 0;

beforeAll(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), "orca-download-retry-"));
  baseBinDir = join(sandboxRoot, "base-bin");
  createBaseBin(baseBinDir);
  curlShimPath = join(sandboxRoot, "fake-curl.mjs");
  sleepShimPath = join(sandboxRoot, "fake-sleep.mjs");
  writeFileSync(curlShimPath, FAKE_CURL_SCRIPT, "utf8");
  writeFileSync(sleepShimPath, FAKE_SLEEP_SCRIPT, "utf8");
});

afterAll(() => {
  if (sandboxRoot.length > 0) {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

async function runHelper(
  steps: readonly FakeCurlStep[],
  secondsPerSleep = 0,
  maxElapsed?: number,
): Promise<HelperResult> {
  caseSeq += 1;
  const runDir = join(sandboxRoot, `case-${String(caseSeq)}`);
  const binDir = join(runDir, "bin");
  const outDir = join(runDir, "out");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const statePath = join(runDir, "curl-state");
  const curlLogPath = join(runDir, "curl-log");
  const sleepLogPath = join(runDir, "sleep-log");
  const clockPath = join(runDir, "clock");
  const cfgPath = join(runDir, "cfg.json");
  const outputPath = join(outDir, "artifact.tar.gz");

  writeFileSync(statePath, "0", "utf8");
  writeFileSync(curlLogPath, "", "utf8");
  writeFileSync(sleepLogPath, "", "utf8");
  writeFileSync(clockPath, "", "utf8");
  writeFileSync(cfgPath, JSON.stringify({ statePath, curlLogPath, clockPath, steps }), "utf8");

  const curlWrapper = join(binDir, "curl");
  writeFileSync(
    curlWrapper,
    `#!/bin/sh\nexec ${[process.execPath, curlShimPath, cfgPath].map(shQuote).join(" ")} "$@"\n`,
    "utf8",
  );
  chmodSync(curlWrapper, 0o755);

  const sleepWrapper = join(binDir, "sleep");
  writeFileSync(
    sleepWrapper,
    `#!/bin/sh\nexec ${[process.execPath, sleepShimPath, sleepLogPath, clockPath, String(secondsPerSleep)].map(shQuote).join(" ")} "$@"\n`,
    "utf8",
  );
  chmodSync(sleepWrapper, 0o755);

  const clock = shQuote(clockPath);
  const advanceClock = `if [ -s ${clock} ]; then SECONDS=$((SECONDS + $(cat ${clock}))); : >${clock}; fi`;
  const callArgs =
    maxElapsed === undefined
      ? `download_with_retry "$1" "$2" "$3"`
      : `download_with_retry "$1" "$2" "$3" "$4"`;
  const script = `set -euo pipefail; set -T; trap ${shQuote(advanceClock)} DEBUG; source ${shQuote(HELPER_SCRIPT)}; ${callArgs}`;
  const positional =
    maxElapsed === undefined
      ? ["https://example.invalid/release.tar.gz", outputPath, "release.tar.gz"]
      : ["https://example.invalid/release.tar.gz", outputPath, "release.tar.gz", String(maxElapsed)];
  const proc = await spawnBash(
    script,
    positional,
    { ...process.env, PATH: [binDir, baseBinDir].join(delimiter) },
    runDir,
  );

  const curlLines = readFileSync(curlLogPath, "utf8").split("\n").filter((line) => line.length > 0);
  const sleepArgs = readFileSync(sleepLogPath, "utf8").split("\n").filter((line) => line.length > 0);
  return {
    ...proc,
    outputPath,
    curlCount: curlLines.length,
    sleepArgs,
    leftoverEntries: readdirSync(outDir),
  };
}

describe("download_with_retry 重定向后传输层错误与输出兜底", () => {
  it.each([
    { exitCode: 7, message: "curl: (7) Failed to connect" },
    { exitCode: 28, message: "curl: (28) Operation timed out" },
    { exitCode: 56, message: "curl: (56) Recv failure: Connection reset by peer" },
  ])("http_code=302 且 curl_exit=$exitCode 后第 2 次成功时应重试并成功", async ({ exitCode, message }) => {
    const res = await runHelper([
      { httpCode: "302", exitCode, stderrHex: Buffer.from(`${message}\n`, "utf8").toString("hex") },
      { httpCode: "200", exitCode: 0, body: "ok-payload" },
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.curlCount, res.stderr).toBe(2);
    expect(res.sleepArgs, res.stderr).toHaveLength(1);
    expect(existsSync(res.outputPath), res.stderr).toBe(true);
    expect(readFileSync(res.outputPath, "utf8")).toBe("ok-payload");
  });

  it("持续 http_code=302 且 curl_exit=56 时应有限次重试、报 curl 退出码 56 且不留输出文件", async () => {
    const res = await runHelper([
      {
        httpCode: "302",
        exitCode: 56,
        body: "partial",
        stderrHex: Buffer.from("curl: (56) Recv failure: Connection reset by peer\n", "utf8").toString("hex"),
      },
    ]);
    expect(res.code, res.stderr).toBe(56);
    expect(res.curlCount, res.stderr).toBeGreaterThan(1);
    expect(res.curlCount, res.stderr).toBeLessThanOrEqual(4);
    expect(res.sleepArgs.length, res.stderr).toBe(res.curlCount - 1);
    expect(res.stderr).toContain("curl 退出码 56");
    expect(res.stderr).not.toContain("HTTP 302");
    expect(res.leftoverEntries).toEqual([]);
  });

  it("curl_exit=0 但未写入输出文件时必须返回非 0 失败", async () => {
    const res = await runHelper([{ httpCode: "200", exitCode: 0 }]);
    expect(res.code, res.stderr).not.toBe(0);
    expect(res.curlCount).toBe(1);
    expect(res.leftoverEntries).toEqual([]);
  });

  it("非重试且非 0/22 的 curl_exit（即使 http_code=302）应立即停止并报 curl 退出码", async () => {
    const res = await runHelper([
      {
        httpCode: "302",
        exitCode: 60,
        stderrHex: Buffer.from("curl: (60) SSL certificate problem\n", "utf8").toString("hex"),
      },
      { httpCode: "200", exitCode: 0, body: "ok-payload" },
    ]);
    expect(res.code, res.stderr).toBe(60);
    expect(res.curlCount).toBe(1);
    expect(res.sleepArgs).toEqual([]);
    expect(res.stderr).toContain("curl 退出码 60");
    expect(res.stderr).not.toContain("HTTP 302");
    expect(res.leftoverEntries).toEqual([]);
  });

  it("stderr 含非 UTF-8 字节且无尾换行时仍应完成重试并输出报错", async () => {
    const res = await runHelper([
      { httpCode: "302", exitCode: 56, stderrHex: "6375726c3a20fffe" },
      { httpCode: "200", exitCode: 0, body: "ok-payload" },
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.curlCount, res.stderr).toBe(2);
    expect(res.stderr).toContain("curl 退出码 56");
    expect(readFileSync(res.outputPath, "utf8")).toBe("ok-payload");
  });

  it("下载途中卡住直到超时后，第 2 次成功时应重试并成功", async () => {
    const res = await runHelper([
      { httpCode: "200", exitCode: 0, transfer: { seconds: 100_000, bytesPerSecond: 0 } },
      { httpCode: "200", exitCode: 0, body: "ok-payload" },
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.curlCount, res.stderr).toBe(2);
    expect(readFileSync(res.outputPath, "utf8")).toBe("ok-payload");
  });

  it("网速慢但一直有数据、90 秒才下完时不应被中途掐断", async () => {
    const res = await runHelper([
      { httpCode: "200", exitCode: 0, body: "ok-payload", transfer: { seconds: 90, bytesPerSecond: 90_000 } },
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.curlCount, res.stderr).toBe(1);
    expect(readFileSync(res.outputPath, "utf8")).toBe("ok-payload");
  });

  it.each([
    { label: "域名解析失败", exitCode: 6, message: "curl: (6) Could not resolve host: github.com" },
    { label: "TLS 握手时被断开", exitCode: 35, message: "curl: (35) Recv failure: Connection reset by peer" },
    { label: "HTTP/2 流被中断", exitCode: 92, message: "curl: (92) HTTP/2 stream 1 was not closed cleanly" },
  ])("$label（curl $exitCode）后第 2 次成功时应重试并成功", async ({ exitCode, message }) => {
    const res = await runHelper([
      { httpCode: "000", exitCode, stderrHex: Buffer.from(`${message}\n`, "utf8").toString("hex") },
      { httpCode: "200", exitCode: 0, body: "ok-payload" },
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.curlCount, res.stderr).toBe(2);
    expect(res.sleepArgs, res.stderr).toHaveLength(1);
  });

  it("总时长用完后应停止，不再试满次数上限", async () => {
    const res = await runHelper(
      [{ httpCode: "403", exitCode: 22, stderrHex: Buffer.from("curl: (22) 403\n", "utf8").toString("hex") }],
      100_000,
    );
    expect(res.code, res.stderr).not.toBe(0);
    expect(res.curlCount, res.stderr).toBe(2);
    expect(res.leftoverEntries).toEqual([]);
  });

  it("未传第 4 个参数时默认总时长仍为 120s：首次耗时 150s 后断流不再重试", async () => {
    const res = await runHelper([
      {
        httpCode: "200",
        exitCode: 56,
        stderrHex: Buffer.from("curl: (56) Recv failure: Connection reset by peer\n", "utf8").toString("hex"),
        transfer: { seconds: 150, bytesPerSecond: 100_000 },
      },
      { httpCode: "200", exitCode: 0, body: "ok-payload" },
    ]);
    expect(res.code, res.stderr).toBe(56);
    expect(res.curlCount, res.stderr).toBe(1);
    expect(res.sleepArgs, res.stderr).toEqual([]);
    expect(res.leftoverEntries).toEqual([]);
  });

  it("传入第 4 个参数放宽总时长到 300s 时：首次耗时 150s 后断流应继续重试并成功", async () => {
    const res = await runHelper(
      [
        {
          httpCode: "200",
          exitCode: 56,
          stderrHex: Buffer.from("curl: (56) Recv failure: Connection reset by peer\n", "utf8").toString("hex"),
          transfer: { seconds: 150, bytesPerSecond: 100_000 },
        },
        { httpCode: "200", exitCode: 0, body: "ok-payload" },
      ],
      0,
      300,
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.curlCount, res.stderr).toBe(2);
    expect(res.sleepArgs, res.stderr).toHaveLength(1);
    expect(readFileSync(res.outputPath, "utf8")).toBe("ok-payload");
  });
});

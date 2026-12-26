import { parseJson } from "@orca-board/contract";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

interface InstallerTarget {
  readonly name: string;
  readonly scriptPath: string;
  readonly binName: string;
  readonly version: string;
  readonly versionArgs: readonly string[];
  readonly versionPattern: RegExp;
  readonly archiveName: string;
  readonly officialSha256: string;
}

const TARGETS: readonly InstallerTarget[] = [
  {
    name: "gitleaks",
    scriptPath: resolve(REPO_ROOT, "tools/install-gitleaks.sh"),
    binName: "gitleaks",
    version: "8.30.1",
    versionArgs: ["version"],
    versionPattern: /^v?8\.30\.1$/u,
    archiveName: "gitleaks_8.30.1_linux_x64.tar.gz",
    officialSha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  },
  {
    name: "actionlint",
    scriptPath: resolve(REPO_ROOT, "tools/install-actionlint.sh"),
    binName: "actionlint",
    version: "1.7.12",
    versionArgs: ["-version"],
    versionPattern: /^1\.7\.12$/u,
    archiveName: "actionlint_1.7.12_linux_amd64.tar.gz",
    officialSha256: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
  },
];

type CurlStep =
  | { readonly kind: "ok"; readonly payload: "good" | "tampered" }
  | { readonly kind: "http"; readonly status: number }
  | { readonly kind: "curl_error"; readonly exitCode: number; readonly message: string };

const CallEntrySchema = z.object({
  tool: z.enum(["curl", "sleep", "uname", "sha256sum"]),
  url: z.string().optional(),
  duration: z.string().optional(),
  outcome: z.string().optional(),
});

type CallEntry = z.infer<typeof CallEntrySchema>;

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly dest: string;
  readonly elapsedMs: number;
  readonly curlCalls: readonly CallEntry[];
  readonly sleepCalls: readonly CallEntry[];
  readonly destEntries: readonly string[];
}

const EXCLUDED_CMDS = /^(?:uname|curl|wget|sleep|gitleaks|actionlint|openssl|cksum|b2sum|md5|md5sum|sha\d*|sha\d*sum|shasum.*)$/u;

const FAKE_SHIM_SOURCE = String.raw`
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const [cfgPath, tool, ...args] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const record = (entry) => appendFileSync(cfg.log, JSON.stringify(entry) + "\n");

function handleUname() {
  let machine = false;
  for (const a of args) {
    if (a === "-m" || a === "--machine") machine = true;
  }
  record({ tool: "uname" });
  process.stdout.write((machine ? "x86_64" : "Linux") + "\n");
}

function handleSleep() {
  const duration = args.join(" ");
  record({ tool: "sleep", duration });
  process.exit(0);
}

function handleSha256sum() {
  const check = args.includes("-c") || args.includes("--check");
  record({ tool: "sha256sum" });
  if (!check) process.exit(2);
  const lines = readFileSync(0, "utf8").split(/\r?\n/).filter((l) => l.length > 0);
  let validCount = 0;
  let mismatches = 0;
  for (const line of lines) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (m === null) {
      mismatches += 1;
      continue;
    }
    validCount += 1;
    let hex = createHash("sha256").update(readFileSync(m[2])).digest("hex");
    if (hex === cfg.goodDigest) hex = cfg.officialSha256;
    if (hex !== m[1].toLowerCase()) mismatches += 1;
  }
  process.exit(validCount === 0 || mismatches > 0 ? 1 : 0);
}

function formatWriteOut(template, status, exitCode) {
  return template
    .replaceAll("\\n", "\n")
    .replaceAll("\\r", "\r")
    .replaceAll("\\t", "\t")
    .replaceAll("%{http_code}", status)
    .replaceAll("%{response_code}", status)
    .replaceAll("%{exitcode}", String(exitCode));
}

function parseCurlArgs() {
  const longWithValue = new Set([
    "--output",
    "--write-out",
    "--dump-header",
    "--connect-timeout",
    "--max-time",
    "--retry",
    "--retry-delay",
    "--retry-max-time",
    "--header",
    "--user-agent",
    "--referer",
    "--request",
    "--proxy",
    "--data",
    "--data-raw",
    "--data-binary",
    "--resolve",
    "--user",
    "--output-dir",
    "--max-redirs",
    "--speed-limit",
    "--speed-time",
    "--cookie",
    "--cookie-jar",
    "--config",
    "--cert",
    "--key",
    "--cacert",
    "--range",
    "--upload-file",
  ]);
  const shortWithValue = "ACDEFHKQTUXYbcdemruxyz";
  let fail = false;
  let silent = false;
  let showError = false;
  let outFile = null;
  let writeOut = null;
  let dumpHeader = null;
  let url = null;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDoubleDash) {
      if (url === null) url = a;
      continue;
    }
    if (a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (a === "--fail" || a === "--fail-with-body") {
      fail = true;
      continue;
    }
    if (a === "--silent") {
      silent = true;
      continue;
    }
    if (a === "--show-error") {
      showError = true;
      continue;
    }
    if (a === "--location") continue;
    if (a === "-o" || a === "--output") {
      outFile = args[++i];
      continue;
    }
    if (a.startsWith("--output=")) {
      outFile = a.slice("--output=".length);
      continue;
    }
    if (a === "-w" || a === "--write-out") {
      writeOut = args[++i];
      continue;
    }
    if (a.startsWith("--write-out=")) {
      writeOut = a.slice("--write-out=".length);
      continue;
    }
    if (a === "-D" || a === "--dump-header") {
      dumpHeader = args[++i];
      continue;
    }
    if (a.startsWith("--dump-header=")) {
      dumpHeader = a.slice("--dump-header=".length);
      continue;
    }
    if (longWithValue.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-") && a !== "-") {
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        const rest = a.slice(j + 1);
        if (ch === "f") fail = true;
        else if (ch === "s") silent = true;
        else if (ch === "S") showError = true;
        else if (ch === "L") continue;
        else if (ch === "o") {
          outFile = rest.length > 0 ? rest : args[++i];
          break;
        } else if (ch === "w") {
          writeOut = rest.length > 0 ? rest : args[++i];
          break;
        } else if (ch === "D") {
          dumpHeader = rest.length > 0 ? rest : args[++i];
          break;
        } else if (shortWithValue.includes(ch)) {
          if (rest.length === 0) i += 1;
          break;
        }
      }
      continue;
    }
    if (/^https?:\/\//i.test(a)) url = a;
  }

  return { fail, silent, showError, outFile, writeOut, dumpHeader, url };
}

function handleCurl() {
  const parsed = parseCurlArgs();
  const statePath = cfg.state;
  const idx = Number(readFileSync(statePath, "utf8").trim() || "0");
  writeFileSync(statePath, String(idx + 1));
  const steps = cfg.steps;
  const step = steps[Math.min(idx, steps.length - 1)];
  const outcome = step.kind === "http" ? "http:" + String(step.status) : step.kind === "curl_error" ? "curl:" + String(step.exitCode) : "ok:" + step.payload;
  record({ tool: "curl", url: parsed.url ?? "", outcome });

  const emitWriteOut = (status, exitCode) => {
    if (parsed.writeOut !== null) {
      process.stdout.write(formatWriteOut(parsed.writeOut, status, exitCode));
    }
  };

  if (step.kind === "ok") {
    const src = step.payload === "tampered" ? cfg.tamperedPayload : cfg.goodPayload;
    if (parsed.dumpHeader !== null && parsed.dumpHeader !== "-") {
      writeFileSync(parsed.dumpHeader, "HTTP/1.1 200 OK\r\n\r\n");
    }
    if (parsed.outFile === null || parsed.outFile === "-") {
      process.stdout.write(readFileSync(src));
    } else {
      copyFileSync(src, parsed.outFile);
    }
    emitWriteOut("200", 0);
    process.exit(0);
  }

  if (step.kind === "http") {
    const statusStr = String(step.status);
    if (parsed.dumpHeader !== null && parsed.dumpHeader !== "-") {
      writeFileSync(parsed.dumpHeader, "HTTP/1.1 " + statusStr + " Error\r\n\r\n");
    }
    if (parsed.fail) {
      if (!parsed.silent || parsed.showError) {
        process.stderr.write("curl: (22) The requested URL returned error: " + statusStr + "\n");
      }
      emitWriteOut(statusStr, 22);
      process.exit(22);
    }
    const body = "HTTP " + statusStr + "\n";
    if (parsed.outFile === null || parsed.outFile === "-") {
      process.stdout.write(body);
    } else {
      writeFileSync(parsed.outFile, body);
    }
    emitWriteOut(statusStr, 0);
    process.exit(0);
  }

  if (!parsed.silent || parsed.showError) {
    process.stderr.write("curl: (" + String(step.exitCode) + ") " + step.message + "\n");
  }
  emitWriteOut("000", step.exitCode);
  process.exit(step.exitCode);
}

if (tool === "uname") handleUname();
else if (tool === "sleep") handleSleep();
else if (tool === "sha256sum") handleSha256sum();
else if (tool === "curl") handleCurl();
else process.exit(2);
`;

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function isExecutable(filePath: string): boolean {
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

function buildBaseBin(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const seen = new Set<string>();
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (entry.length === 0) continue;
    for (const name of safeReaddir(entry)) {
      if (seen.has(name) || EXCLUDED_CMDS.test(name)) continue;
      const full = join(entry, name);
      if (!isExecutable(full)) continue;
      seen.add(name);
      symlinkSync(full, join(dir, name));
    }
  }
}

function spawnRun(
  bin: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bin, [...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function createTarball(
  root: string,
  target: InstallerTarget,
  variant: "good" | "tampered",
): Promise<string> {
  const srcDir = join(root, `${target.name}-${variant}-src`);
  mkdirSync(srcDir, { recursive: true });
  const binContent = `#!/bin/sh\necho ${target.version}\n`;
  writeFileSync(join(srcDir, target.binName), binContent, "utf8");
  chmodSync(join(srcDir, target.binName), 0o755);
  writeFileSync(join(srcDir, "MARKER"), `${target.name}-${variant}\n`, "utf8");
  const archivePath = join(root, `${target.name}-${variant}.tar.gz`);
  const tarRes = await spawnRun("tar", ["-czf", archivePath, "-C", srcDir, target.binName, "MARKER"], process.env, root);
  if (tarRes.code !== 0) throw new Error(`tar 失败（${String(tarRes.code)}）：${tarRes.stderr}`);
  return archivePath;
}

function formatDebug(res: RunResult): string {
  return [
    `code=${String(res.code)}`,
    `elapsedMs=${String(res.elapsedMs)}`,
    `curlCalls=${JSON.stringify(res.curlCalls)}`,
    `sleepCalls=${JSON.stringify(res.sleepCalls)}`,
    `destEntries=${JSON.stringify(res.destEntries)}`,
    `stdout=${res.stdout}`,
    `stderr=${res.stderr}`,
  ].join("\n");
}

function assertPositiveSleeps(res: RunResult, minCount: number): void {
  const debug = formatDebug(res);
  expect(res.sleepCalls.length, debug).toBeGreaterThanOrEqual(minCount);
  for (const call of res.sleepCalls) {
    const secs = Number(call.duration);
    expect(Number.isFinite(secs) && secs > 0, debug).toBe(true);
  }
}

let sandboxRoot = "";
let baseBinDir = "";
let shimScript = "";
let seq = 0;
const fixtures = new Map<string, { readonly good: string; readonly tampered: string; readonly goodDigest: string }>();

beforeAll(async () => {
  sandboxRoot = mkdtempSync(join(tmpdir(), "orca-install-retry-"));
  baseBinDir = join(sandboxRoot, "base-bin");
  buildBaseBin(baseBinDir);
  shimScript = join(sandboxRoot, "shim.mjs");
  writeFileSync(shimScript, FAKE_SHIM_SOURCE, "utf8");
  for (const target of TARGETS) {
    const good = await createTarball(sandboxRoot, target, "good");
    const tampered = await createTarball(sandboxRoot, target, "tampered");
    const goodDigest = createHash("sha256").update(readFileSync(good)).digest("hex");
    fixtures.set(target.name, { good, tampered, goodDigest });
  }
});

afterAll(() => {
  if (sandboxRoot.length > 0) {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

async function runInstaller(target: InstallerTarget, steps: readonly CurlStep[]): Promise<RunResult> {
  seq += 1;
  const fixture = fixtures.get(target.name);
  if (fixture === undefined) throw new Error(`missing fixture for ${target.name}`);
  const runDir = join(sandboxRoot, `run-${String(seq)}`);
  const binDir = join(runDir, "bin");
  const dest = join(runDir, "dest");
  const home = join(runDir, "home");
  for (const sub of [binDir, dest, home]) mkdirSync(sub, { recursive: true });
  const log = join(runDir, "calls.jsonl");
  const state = join(runDir, "curl-state");
  const cfgPath = join(runDir, "cfg.json");
  writeFileSync(log, "", "utf8");
  writeFileSync(state, "0", "utf8");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      log,
      state,
      steps,
      goodPayload: fixture.good,
      tamperedPayload: fixture.tampered,
      goodDigest: fixture.goodDigest,
      officialSha256: target.officialSha256,
    }),
    "utf8",
  );
  for (const tool of ["uname", "sleep", "sha256sum", "curl"]) {
    const wrapper = join(binDir, tool);
    const cmd = [process.execPath, shimScript, cfgPath, tool].map(shQuote).join(" ");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${cmd} "$@"\n`, "utf8");
    chmodSync(wrapper, 0o755);
  }
  const env = { ...process.env, PATH: [binDir, baseBinDir].join(delimiter), HOME: home };
  const startedAt = Date.now();
  const proc = await spawnRun(target.scriptPath, [dest], env, runDir);
  const elapsedMs = Date.now() - startedAt;
  const entries: CallEntry[] = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => parseJson(line, CallEntrySchema));
  return {
    ...proc,
    dest,
    elapsedMs,
    curlCalls: entries.filter((e) => e.tool === "curl"),
    sleepCalls: entries.filter((e) => e.tool === "sleep"),
    destEntries: readdirSync(dest),
  };
}

describe.each(TARGETS)("$name 安装脚本下载重试与校验守卫", (target) => {
  it("首次即返回正确包时应只下一次并装入对应版本", async () => {
    const res = await runInstaller(target, [{ kind: "ok", payload: "good" }]);
    const debug = formatDebug(res);
    expect(res.code, debug).toBe(0);
    expect(res.curlCalls, debug).toHaveLength(1);
    expect(res.curlCalls[0]?.url, debug).toContain(target.archiveName);
    expect(res.sleepCalls, debug).toEqual([]);
    const installed = join(res.dest, target.binName);
    expect(existsSync(installed), debug).toBe(true);
    const versionRes = await spawnRun(installed, target.versionArgs, process.env, res.dest);
    expect(versionRes.code, versionRes.stderr).toBe(0);
    expect(versionRes.stdout.trim().split("\n")[0]).toMatch(target.versionPattern);
  });

  it("首次回 403、第二次返回正确包时应重试成功并装入对应版本", async () => {
    const res = await runInstaller(target, [
      { kind: "http", status: 403 },
      { kind: "ok", payload: "good" },
    ]);
    const debug = formatDebug(res);
    expect(res.code, debug).toBe(0);
    expect(res.curlCalls, debug).toHaveLength(2);
    expect(res.curlCalls[0]?.url, debug).toContain(target.archiveName);
    expect(res.curlCalls[1]?.url, debug).toContain(target.archiveName);
    assertPositiveSleeps(res, 1);
    expect(res.elapsedMs, debug).toBeLessThan(15_000);
    const installed = join(res.dest, target.binName);
    expect(existsSync(installed), debug).toBe(true);
    const versionRes = await spawnRun(installed, target.versionArgs, process.env, res.dest);
    expect(versionRes.code, versionRes.stderr).toBe(0);
    expect(versionRes.stdout.trim().split("\n")[0]).toMatch(target.versionPattern);
  });

  const transientCases: readonly {
    readonly label: string;
    readonly step: CurlStep;
    readonly errorPattern: RegExp;
  }[] = [
    { label: "HTTP 403", step: { kind: "http", status: 403 }, errorPattern: /(?<!\d)403(?!\d)/u },
    { label: "HTTP 429", step: { kind: "http", status: 429 }, errorPattern: /(?<!\d)429(?!\d)/u },
    { label: "HTTP 503", step: { kind: "http", status: 503 }, errorPattern: /(?<!\d)503(?!\d)/u },
    {
      label: "连接失败（curl 7）",
      step: { kind: "curl_error", exitCode: 7, message: "Failed to connect to github.com port 443" },
      errorPattern: /(?<!\d)7(?!\d)|failed to connect/iu,
    },
    {
      label: "连接超时（curl 28）",
      step: { kind: "curl_error", exitCode: 28, message: "Operation timed out after 30000 milliseconds" },
      errorPattern: /(?<!\d)28(?!\d)|timed out/iu,
    },
    {
      label: "连接断开（curl 56）",
      step: { kind: "curl_error", exitCode: 56, message: "Recv failure: Connection reset by peer" },
      errorPattern: /(?<!\d)56(?!\d)|connection reset/iu,
    },
  ];

  it.each(transientCases)("持续返回 $label 时应有限次重试并报出尝试次数与末次错误，且不装入文件", async ({ step, errorPattern }) => {
    const res = await runInstaller(target, [step]);
    const debug = formatDebug(res);
    const attempts = res.curlCalls.length;
    expect(res.code, debug).not.toBe(0);
    expect(attempts, debug).toBeGreaterThan(1);
    expect(attempts, debug).toBeLessThanOrEqual(10);
    assertPositiveSleeps(res, 1);
    expect(res.elapsedMs, debug).toBeLessThan(15_000);
    expect(res.stderr, debug).toMatch(new RegExp(`(?<!\\d)${String(attempts)}(?!\\d)`, "u"));
    expect(res.stderr, debug).toMatch(errorPattern);
    expect(res.destEntries, debug).toEqual([]);
  });

  it("下载到的文件校验和不匹配时只下一次即停且不装入文件", async () => {
    const res = await runInstaller(target, [
      { kind: "ok", payload: "tampered" },
      { kind: "ok", payload: "good" },
    ]);
    const debug = formatDebug(res);
    expect(res.code, debug).not.toBe(0);
    expect(res.curlCalls, debug).toHaveLength(1);
    expect(res.sleepCalls, debug).toEqual([]);
    expect(res.stderr, debug).toContain("SHA-256");
    expect(res.destEntries, debug).toEqual([]);
  });

  it("非临时错误 HTTP 404 不应盲目重试且不装入文件", async () => {
    const res = await runInstaller(target, [
      { kind: "http", status: 404 },
      { kind: "ok", payload: "good" },
    ]);
    const debug = formatDebug(res);
    expect(res.code, debug).not.toBe(0);
    expect(res.curlCalls, debug).toHaveLength(1);
    expect(res.sleepCalls, debug).toEqual([]);
    expect(res.destEntries, debug).toEqual([]);
  });
});

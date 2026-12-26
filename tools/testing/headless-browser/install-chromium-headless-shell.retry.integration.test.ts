import { spawn, spawnSync } from "node:child_process";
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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const INSTALL_SCRIPT = resolve(REPO_ROOT, "tools/testing/headless-browser/install-chromium-headless-shell.sh");
const REVISION = "1255";
const TARGET_DIR_NAME = `chromium_headless_shell-${REVISION}`;
const SUBDIR = "chrome-headless-shell-linux64";
const EXPECTED_URL_PATH = `/linux64/${SUBDIR}.zip`;
const PINNED_ZIP_SUM = "77a6442fd3c8acd3bef9e1067fc26f5ef464277d22f0e8cb58dc3e4077a3e458";
const PINNED_BIN_SUM = "24eb0a14de64ab0c9c2e283a5512ca817db64af8fd853cdb4d818f19a8e23b9b";
const PINNED_TREE_SUM = "aef897924c789c7f068bb1e0a24886a2829bc6f965ff5c7872f8fe74d56eff08";
const GOOD_BIN_BYTES = Buffer.from("#!/bin/sh\necho fake-chromium-headless-shell\n", "utf8");
const TAMPERED_ZIP_BYTES = Buffer.from("not-a-valid-chromium-zip", "utf8");
const EXCLUDED_CMDS = /^(?:uname|sleep|sha\d*|sha\d*sum|shasum.*)$/u;

const CurlStepSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("good_zip") }),
  z.object({ kind: z.literal("curl_error"), exitCode: z.number(), httpCode: z.string(), message: z.string() }),
]);

type CurlStep = z.infer<typeof CurlStepSchema>;

interface ServerResponseStep {
  readonly status: number;
  readonly body: Buffer;
}

interface InstallerRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly cacheDir: string;
  readonly cacheEntries: readonly string[];
  readonly targetBin: string;
  readonly elapsedMs: number;
  readonly sleepArgs: readonly string[];
  readonly curlCalls: readonly string[];
}

const SHIM_SCRIPT = String.raw`
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const [cfgPath, tool, ...args] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

if (tool === "uname") {
  process.stdout.write((args.includes("-m") ? "x86_64" : "Linux") + "\n");
  process.exit(0);
}

if (tool === "sleep") {
  appendFileSync(cfg.sleepLog, args.join(" ") + "\n");
  process.exit(0);
}

if (tool === "sha256sum") {
  if (args.includes("-c") || args.includes("--check")) {
    const lines = readFileSync(0, "utf8").split(/\r?\n/).filter((line) => line.length > 0);
    let ok = lines.length > 0;
    for (const line of lines) {
      const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
      if (match === null) {
        ok = false;
        continue;
      }
      const realHex = sha256(readFileSync(match[2]));
      const effectiveHex = cfg.fileAliases[realHex] ?? realHex;
      if (effectiveHex !== match[1].toLowerCase()) ok = false;
    }
    process.exit(ok ? 0 : 1);
  }
  const files = args.filter((arg) => arg !== "-" && !arg.startsWith("-"));
  if (files.length === 0) {
    const realHex = sha256(readFileSync(0));
    const effectiveHex = cfg.treeAliases[realHex] ?? realHex;
    process.stdout.write(effectiveHex + "  -\n");
    process.exit(0);
  }
  for (const file of files) {
    process.stdout.write(sha256(readFileSync(file)) + "  " + file + "\n");
  }
  process.exit(0);
}

if (tool === "curl") {
  let outFile = "";
  let writeOut = "";
  let url = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-o" || arg === "--output") {
      outFile = args[++i] ?? "";
    } else if (arg.startsWith("--output=")) {
      outFile = arg.slice("--output=".length);
    } else if (arg === "-w" || arg === "--write-out") {
      writeOut = args[++i] ?? "";
    } else if (arg.startsWith("--write-out=")) {
      writeOut = arg.slice("--write-out=".length);
    } else if (/^https?:\/\//i.test(arg)) {
      url = arg;
    }
  }
  const idx = Number(readFileSync(cfg.curlState, "utf8").trim() || "0");
  writeFileSync(cfg.curlState, String(idx + 1));
  const step = cfg.curlSteps[Math.min(idx, cfg.curlSteps.length - 1)];
  appendFileSync(cfg.curlLog, step.kind + ":" + (step.kind === "curl_error" ? String(step.exitCode) : "200") + " " + url + "\n");
  const emitStatus = (code) => {
    if (writeOut.length > 0) {
      process.stdout.write(writeOut.replaceAll("%{http_code}", code).replaceAll("%{response_code}", code));
    }
  };
  if (step.kind === "good_zip") {
    copyFileSync(cfg.goodZipPath, outFile);
    emitStatus("200");
    process.exit(0);
  }
  process.stderr.write("curl: (" + String(step.exitCode) + ") " + step.message + "\n");
  emitStatus(step.httpCode);
  process.exit(step.exitCode);
}

process.exit(2);
`;

let sandboxRoot = "";
let baseBinDir = "";
let shimPath = "";
let goodZipPath = "";
let tamperedBinZipPath = "";
let tamperedTreeZipPath = "";
let goodZipDigest = "";
let tamperedBinZipDigest = "";
let tamperedTreeZipDigest = "";
let goodBinDigest = "";
let goodTreeDigest = "";
let runSeq = 0;

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function buildZip(outputPath: string, entries: readonly (readonly [string, Buffer])[]): void {
  const manifest = entries.map(([relPath, content]) => ({
    path: relPath,
    dataB64: content.toString("base64"),
  }));
  const py = [
    "import base64, json, sys, zipfile",
    "out_path, raw = sys.argv[1], sys.argv[2]",
    "with zipfile.ZipFile(out_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:",
    "    for item in json.loads(raw):",
    "        zf.writestr(item['path'], base64.b64decode(item['dataB64']))",
  ].join("\n");
  const res = spawnSync("python3", ["-c", py, outputPath, JSON.stringify(manifest)], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`创建测试 zip 失败：${res.stderr}`);
  }
}

function readDirNames(dir: string): readonly string[] {
  try {
    return readdirSync(dir);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return [];
    throw err;
  }
}

function isExecutableBinary(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
}

function buildBaseBin(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const seen = new Set<string>();
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (entry.length === 0) continue;
    for (const name of readDirNames(entry)) {
      if (seen.has(name) || EXCLUDED_CMDS.test(name)) continue;
      const full = join(entry, name);
      if (!isExecutableBinary(full)) continue;
      seen.add(name);
      symlinkSync(full, join(dir, name));
    }
  }
}

function startSequenceServer(responses: readonly ServerResponseStep[]): Promise<{
  readonly server: Server;
  readonly baseUrl: string;
  readonly requestPaths: string[];
}> {
  const requestPaths: string[] = [];
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      const idx = Math.min(requestPaths.length, responses.length - 1);
      requestPaths.push(req.url ?? "");
      const step = responses[idx];
      if (step === undefined) {
        res.writeHead(500);
        res.end("missing response step");
        return;
      }
      res.writeHead(step.status, {
        "content-type": step.status === 200 ? "application/zip" : "text/plain",
      });
      res.end(step.body);
    });
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        rejectPromise(new Error("Unexpected server address"));
        return;
      }
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${String(addr.port)}`, requestPaths });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => {
      resolveClose();
    });
  });
}

function spawnInstaller(
  cacheDir: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("bash", [INSTALL_SCRIPT, cacheDir], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 9_000,
      killSignal: "SIGKILL",
    });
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

function readLines(filePath: string): readonly string[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

async function runInstallerScenario(options: {
  readonly baseUrl: string;
  readonly extraZipAliases?: Readonly<Record<string, string>>;
  readonly curlSteps?: readonly CurlStep[];
}): Promise<InstallerRunResult> {
  runSeq += 1;
  const runDir = join(sandboxRoot, `run-${String(runSeq)}`);
  const binDir = join(runDir, "bin");
  const cacheDir = join(runDir, "cache");
  for (const dir of [binDir, cacheDir]) mkdirSync(dir, { recursive: true });

  const sleepLog = join(runDir, "sleep.log");
  const curlLog = join(runDir, "curl.log");
  const curlState = join(runDir, "curl.state");
  const cfgPath = join(runDir, "cfg.json");
  writeFileSync(sleepLog, "", "utf8");
  writeFileSync(curlLog, "", "utf8");
  writeFileSync(curlState, "0", "utf8");

  const fileAliases: Record<string, string> = {
    [goodZipDigest]: PINNED_ZIP_SUM,
    [goodBinDigest]: PINNED_BIN_SUM,
    ...options.extraZipAliases,
  };
  const treeAliases: Record<string, string> = {
    [goodTreeDigest]: PINNED_TREE_SUM,
  };

  writeFileSync(
    cfgPath,
    JSON.stringify({
      sleepLog,
      curlLog,
      curlState,
      goodZipPath,
      fileAliases,
      treeAliases,
      curlSteps: options.curlSteps ?? [],
    }),
    "utf8",
  );

  const tools = options.curlSteps !== undefined ? ["uname", "sleep", "sha256sum", "curl"] : ["uname", "sleep", "sha256sum"];
  for (const tool of tools) {
    const wrapper = join(binDir, tool);
    const cmd = [process.execPath, shimPath, cfgPath, tool].map(shQuote).join(" ");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${cmd} "$@"\n`, "utf8");
    chmodSync(wrapper, 0o755);
  }

  const startedAt = Date.now();
  const proc = await spawnInstaller(
    cacheDir,
    {
      ...process.env,
      PATH: [binDir, baseBinDir].join(delimiter),
      ORCA_PLAYWRIGHT_DOWNLOAD_BASE_URL: options.baseUrl,
    },
    runDir,
  );
  const elapsedMs = Date.now() - startedAt;

  return {
    ...proc,
    cacheDir,
    cacheEntries: readdirSync(cacheDir),
    targetBin: join(cacheDir, TARGET_DIR_NAME, SUBDIR, "chrome-headless-shell"),
    elapsedMs,
    sleepArgs: readLines(sleepLog),
    curlCalls: readLines(curlLog),
  };
}

function formatRunDebug(res: InstallerRunResult): string {
  return [
    `code=${String(res.code)}`,
    `elapsedMs=${String(res.elapsedMs)}`,
    `cacheEntries=${JSON.stringify(res.cacheEntries)}`,
    `sleepArgs=${JSON.stringify(res.sleepArgs)}`,
    `curlCalls=${JSON.stringify(res.curlCalls)}`,
    `stdout=${res.stdout}`,
    `stderr=${res.stderr}`,
  ].join("\n");
}

function expectInstalledCleanly(res: InstallerRunResult): void {
  const debug = formatRunDebug(res);
  expect(res.code, debug).toBe(0);
  expect(res.cacheEntries, debug).toEqual([TARGET_DIR_NAME]);
  expect(existsSync(res.targetBin), debug).toBe(true);
  expect(statSync(res.targetBin).mode & 0o111, debug).not.toBe(0);
  expect(sha256Hex(readFileSync(res.targetBin)), debug).toBe(goodBinDigest);
}

function expectPositiveSleeps(sleepArgs: readonly string[], expectedCount: number, debug: string): void {
  expect(sleepArgs, debug).toHaveLength(expectedCount);
  for (const arg of sleepArgs) {
    const secs = Number(arg);
    expect(Number.isFinite(secs) && secs > 0, debug).toBe(true);
  }
}

beforeAll(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), "orca-browser-retry-"));
  baseBinDir = join(sandboxRoot, "base-bin");
  buildBaseBin(baseBinDir);
  shimPath = join(sandboxRoot, "shim.mjs");
  writeFileSync(shimPath, SHIM_SCRIPT, "utf8");

  const binEntry = `${SUBDIR}/chrome-headless-shell`;
  goodZipPath = join(sandboxRoot, "good.zip");
  tamperedBinZipPath = join(sandboxRoot, "tampered-bin.zip");
  tamperedTreeZipPath = join(sandboxRoot, "tampered-tree.zip");

  buildZip(goodZipPath, [[binEntry, GOOD_BIN_BYTES]]);
  buildZip(tamperedBinZipPath, [[binEntry, Buffer.from("tampered-binary\n", "utf8")]]);
  buildZip(tamperedTreeZipPath, [
    [binEntry, GOOD_BIN_BYTES],
    [`${SUBDIR}/extra.dat`, Buffer.from("unexpected-extra-file", "utf8")],
  ]);

  goodZipDigest = sha256Hex(readFileSync(goodZipPath));
  tamperedBinZipDigest = sha256Hex(readFileSync(tamperedBinZipPath));
  tamperedTreeZipDigest = sha256Hex(readFileSync(tamperedTreeZipPath));
  goodBinDigest = sha256Hex(GOOD_BIN_BYTES);
  goodTreeDigest = sha256Hex(Buffer.from(`${goodBinDigest}  ./${binEntry}\n`, "utf8"));
});

afterAll(() => {
  if (sandboxRoot.length > 0) {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
});

describe("install-chromium-headless-shell.sh 下载重试与校验", () => {
  it("本机服务首次返回 HTTP 200 正确 zip 时只请求 1 次并安装成功，不留临时目录", async () => {
    const server = await startSequenceServer([
      { status: 200, body: readFileSync(goodZipPath) },
    ]);
    try {
      const res = await runInstallerScenario({ baseUrl: server.baseUrl });
      const debug = formatRunDebug(res);
      expectInstalledCleanly(res);
      expect(server.requestPaths, debug).toEqual([EXPECTED_URL_PATH]);
      expect(res.sleepArgs, debug).toEqual([]);
    } finally {
      await closeServer(server.server);
    }
  });

  it.each([503, 403])("本机服务首次返回 HTTP %i、第二次返回正确 zip 时应经共用重试装成功", async (status) => {
    const server = await startSequenceServer([
      { status, body: Buffer.from(`HTTP ${String(status)}`) },
      { status: 200, body: readFileSync(goodZipPath) },
    ]);
    try {
      const res = await runInstallerScenario({ baseUrl: server.baseUrl });
      const debug = formatRunDebug(res);
      expectInstalledCleanly(res);
      expect(server.requestPaths, debug).toEqual([EXPECTED_URL_PATH, EXPECTED_URL_PATH]);
      expectPositiveSleeps(res.sleepArgs, 1, debug);
      expect(res.stderr, debug).toMatch(
        new RegExp(`下载失败（.+），第 1 次尝试出错（HTTP ${String(status)}(?:[^（）]|（[^（）]*）)*），\\d+ 秒后重试`, "u"),
      );
      expect(res.elapsedMs, debug).toBeLessThan(10_000);
    } finally {
      await closeServer(server.server);
    }
  });

  it("本机服务持续返回 HTTP 503 时应试满 4 次并按共用格式报错，不装且清空临时目录", async () => {
    const server = await startSequenceServer([
      { status: 503, body: Buffer.from("Service Unavailable") },
    ]);
    try {
      const res = await runInstallerScenario({ baseUrl: server.baseUrl });
      const debug = formatRunDebug(res);
      expect(res.code, debug).not.toBe(0);
      expect(server.requestPaths, debug).toHaveLength(4);
      expectPositiveSleeps(res.sleepArgs, 3, debug);
      expect(res.stderr, debug).toMatch(/下载失败（.+）：试了 4 次仍未成功，最后一次错误：HTTP 503/u);
      expect(res.cacheEntries, debug).toEqual([]);
      expect(res.elapsedMs, debug).toBeLessThan(10_000);
    } finally {
      await closeServer(server.server);
    }
  });

  it.each([
    { exitCode: 56, message: "Recv failure: Connection reset by peer" },
    { exitCode: 28, message: "Operation timed out" },
    { exitCode: 6, message: "Could not resolve host" },
    { exitCode: 35, message: "SSL connect error" },
    { exitCode: 92, message: "HTTP/2 stream error" },
  ])("假 curl 首次退出码 $exitCode（带 302 跳转码）后重试成功并走共用重试提示", async ({ exitCode, message }) => {
    const curlSteps = parseJson(
      JSON.stringify([
        { kind: "curl_error", exitCode, httpCode: "302", message },
        { kind: "good_zip" },
      ]),
      z.array(CurlStepSchema),
    );
    const res = await runInstallerScenario({ baseUrl: "http://127.0.0.1:9", curlSteps });
    const debug = formatRunDebug(res);
    expectInstalledCleanly(res);
    expect(res.curlCalls, debug).toHaveLength(2);
    expectPositiveSleeps(res.sleepArgs, 1, debug);
    expect(res.stderr, debug).toMatch(
      new RegExp(`下载失败（.+），第 1 次尝试出错（curl 退出码 ${String(exitCode)}(?:[^（）]|（[^（）]*）)*），\\d+ 秒后重试`, "u"),
    );
    expect(res.stderr, debug).not.toContain("HTTP 302");
  });

  it("假 curl 持续退出码 56 时应试满 4 次并按共用格式报错，不装且清空临时目录", async () => {
    const curlSteps = parseJson(
      JSON.stringify([
        { kind: "curl_error", exitCode: 56, httpCode: "302", message: "Connection reset by peer" },
      ]),
      z.array(CurlStepSchema),
    );
    const res = await runInstallerScenario({ baseUrl: "http://127.0.0.1:9", curlSteps });
    const debug = formatRunDebug(res);
    expect(res.code, debug).toBe(56);
    expect(res.curlCalls, debug).toHaveLength(4);
    expectPositiveSleeps(res.sleepArgs, 3, debug);
    expect(res.stderr, debug).toMatch(/下载失败（.+）：试了 4 次仍未成功，最后一次错误：curl 退出码 56/u);
    expect(res.stderr, debug).not.toContain("HTTP 302");
    expect(res.cacheEntries, debug).toEqual([]);
  });

  it("HTTP 200 但 zip 校验值不对时只请求 1 次就停，不装且清空临时目录", async () => {
    const server = await startSequenceServer([
      { status: 200, body: TAMPERED_ZIP_BYTES },
      { status: 200, body: readFileSync(goodZipPath) },
    ]);
    try {
      const res = await runInstallerScenario({ baseUrl: server.baseUrl });
      const debug = formatRunDebug(res);
      expect(res.code, debug).not.toBe(0);
      expect(server.requestPaths, debug).toHaveLength(1);
      expect(res.sleepArgs, debug).toEqual([]);
      expect(res.stderr, debug).toMatch(/SHA-256.*download-zip/u);
      expect(res.cacheEntries, debug).toEqual([]);
    } finally {
      await closeServer(server.server);
    }
  });

  it("解压后可执行文件校验不对时只请求 1 次就停，不装且清空临时目录", async () => {
    const server = await startSequenceServer([
      { status: 200, body: readFileSync(tamperedBinZipPath) },
      { status: 200, body: readFileSync(goodZipPath) },
    ]);
    try {
      const res = await runInstallerScenario({
        baseUrl: server.baseUrl,
        extraZipAliases: { [tamperedBinZipDigest]: PINNED_ZIP_SUM },
      });
      const debug = formatRunDebug(res);
      expect(res.code, debug).not.toBe(0);
      expect(server.requestPaths, debug).toHaveLength(1);
      expect(res.sleepArgs, debug).toEqual([]);
      expect(res.stderr, debug).toMatch(/SHA-256.*extracted-binary/u);
      expect(res.cacheEntries, debug).toEqual([]);
    } finally {
      await closeServer(server.server);
    }
  });

  it("解压后整目录树校验不对时只请求 1 次就停，不装且清空临时目录", async () => {
    const server = await startSequenceServer([
      { status: 200, body: readFileSync(tamperedTreeZipPath) },
      { status: 200, body: readFileSync(goodZipPath) },
    ]);
    try {
      const res = await runInstallerScenario({
        baseUrl: server.baseUrl,
        extraZipAliases: { [tamperedTreeZipDigest]: PINNED_ZIP_SUM },
      });
      const debug = formatRunDebug(res);
      expect(res.code, debug).not.toBe(0);
      expect(server.requestPaths, debug).toHaveLength(1);
      expect(res.sleepArgs, debug).toEqual([]);
      expect(res.stderr, debug).toMatch(/SHA-256.*extracted-tree/u);
      expect(res.cacheEntries, debug).toEqual([]);
    } finally {
      await closeServer(server.server);
    }
  });

  it("非临时错误 HTTP 404 只请求 1 次就停，不装且清空临时目录", async () => {
    const server = await startSequenceServer([
      { status: 404, body: Buffer.from("Not Found") },
      { status: 200, body: readFileSync(goodZipPath) },
    ]);
    try {
      const res = await runInstallerScenario({ baseUrl: server.baseUrl });
      const debug = formatRunDebug(res);
      expect(res.code, debug).not.toBe(0);
      expect(server.requestPaths, debug).toHaveLength(1);
      expect(res.sleepArgs, debug).toEqual([]);
      expect(res.cacheEntries, debug).toEqual([]);
    } finally {
      await closeServer(server.server);
    }
  });
});

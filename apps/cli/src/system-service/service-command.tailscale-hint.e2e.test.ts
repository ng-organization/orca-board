import { spawn, type ChildProcessByStdio } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { resolveServerEntryPath } from "./serve-command.ts";
import {
  createDefaultServicePlatformAdapter,
  type CommandExecResult,
  type ServicePlatformAdapter,
} from "./service-platform.ts";

const GUI_ERROR_LINE =
  "The Tailscale GUI failed to start: Cannot run Tailscale GUI. Another instance is already running.";
const TEST_DNS_NAME = "m1.tailnet.example";
const CJK_PATTERN = /[\u4e00-\u9fff]/u;
const SERVER_ENTRY = "/opt/orca/server/index.js";

const InstallOutputSchema = z.object({ action: z.string(), pid: z.number(), hints: z.array(z.string()) });
const HealthPidSchema = z.looseObject({
  ok: z.boolean(),
  pid: z.number().int().positive(),
  tailscaleHost: z.looseObject({ status: z.enum(["pending", "ready", "unavailable"]), reason: z.string().optional() }).optional(),
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orca-svc-ts-hint-660-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeNodeWrapper(wrapperPath: string, jsPath: string, jsSource: string): Promise<void> {
  await writeFile(jsPath, jsSource, "utf8");
  const wrapper = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`;
  await writeFile(wrapperPath, wrapper, { encoding: "utf8", mode: 0o755 });
  await chmod(wrapperPath, 0o755);
}

function fakeHcSource(): string {
  return [
    'import { createInterface } from "node:readline";',
    "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'hello') reply(id, { core: { id: 'c1', name: 'local' } });",
    "  else if (method === 'events.subscribe') reply(id, { seq: 1, terminals: [] });",
    "  else if (method === 'terminal.list') reply(id, { terminals: [], hidden_finished: 0, machines: [] });",
    "  else if (method === 'machine.list') reply(id, { machines: [] });",
    "  else reply(id, {});",
    "});",
  ].join("\n");
}

function fakeTailscaleAppSource(): string {
  return [
    `if (process.env.TAILSCALE_BE_CLI !== "1") { process.stdout.write(${JSON.stringify(`${GUI_ERROR_LINE}\n`)}); process.exit(0); }`,
    'if (process.argv[2] === "status" && process.argv[3] === "--json") {',
    `  process.stdout.write(JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "tailnet.example", CurrentTailnet: { MagicDNSEnabled: true }, CertDomains: [${JSON.stringify(TEST_DNS_NAME)}], Self: { DNSName: ${JSON.stringify(`${TEST_DNS_NAME}.`)} } }) + "\\n");`,
    "  process.exit(0);",
    "}",
    'process.stdout.write("{}\\n");',
  ].join("\n");
}

function createFakeDarwinAdapter(params: {
  readonly serverPid: number;
  readonly fetchHealth: (req: Request) => Promise<Response>;
  readonly useRealClock?: boolean;
}): ServicePlatformAdapter {
  const defaultAdapter = createDefaultServicePlatformAdapter();
  const files = new Map<string, string>([[SERVER_ENTRY, ""]]);
  let loaded = false;
  let fakeNow = 1_700_000_000_000;
  const okCmd = (stdout = ""): CommandExecResult => ({
    exitCode: 0, stdout, stderr: "", timedOut: false, spawnErrorCode: null,
  });
  return {
    platform: "darwin",
    execPath: "/opt/homebrew/bin/node",
    getUid: () => 501,
    runCommand(...[, args]) {
      const sub = args[0];
      const target = args[1] ?? "";
      if (sub === "print" && target === "gui/501") return Promise.resolve(okCmd("domain ok\n"));
      if (sub === "print") {
        return Promise.resolve(
          loaded
            ? okCmd(`\tstate = running\n\tpid = ${String(params.serverPid)}\n`)
            : { exitCode: 113, stdout: "", stderr: "not found", timedOut: false, spawnErrorCode: null },
        );
      }
      if (sub === "bootstrap") loaded = true;
      if (sub === "bootout") loaded = false;
      return Promise.resolve(okCmd());
    },
    writeFileAtomic: (filePath, content) => { files.set(filePath, content); return Promise.resolve(); },
    readFileIfExists: (filePath) => Promise.resolve(files.get(filePath) ?? null),
    removeFileIfExists: (filePath) => Promise.resolve(files.delete(filePath)),
    fileExists: (filePath) => Promise.resolve(files.has(filePath)),
    fetchImpl: (input) => {
      if (!loaded) return Promise.reject(new Error("ECONNREFUSED"));
      return params.fetchHealth(input instanceof Request ? input : new Request(input));
    },
    sleep: (ms) => {
      if (params.useRealClock === true) return defaultAdapter.sleep(ms);
      fakeNow += ms;
      return Promise.resolve();
    },
    nowMs: () => (params.useRealClock === true ? defaultAdapter.nowMs() : fakeNow),
  };
}

async function runInstall(params: {
  readonly lang: "zh-CN" | "en";
  readonly orcaHome: string;
  readonly homeDir: string;
  readonly adapter: ServicePlatformAdapter;
  readonly serviceName: string;
  readonly port?: number;
}): Promise<{ readonly exitCode: number; readonly stderr: string; readonly parsed: z.infer<typeof InstallOutputSchema> }> {
  let stdout = "";
  let stderr = "";
  const deps = createDefaultCliDeps({
    env: { ORCA_LANG: params.lang, ORCA_SERVER_ENTRY: SERVER_ENTRY, ORCA_HOME: params.orcaHome },
    homeDir: params.homeDir,
    realHomeDir: params.homeDir,
    writeStdout: (text) => { stdout += text; },
    writeStderr: (text) => { stderr += text; },
    readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    serviceAdapter: params.adapter,
  });
  const args = [
    "service", "install", "--name", params.serviceName,
    ...(params.port !== undefined ? ["--port", String(params.port)] : []),
  ];
  const exitCode = await runOrcaCli(args, deps);
  expect(exitCode, stderr).toBe(CLI_EXIT_CODES.OK);
  return { exitCode, stderr, parsed: parseJson(stdout, InstallOutputSchema) };
}

function assertBilingualTailscaleHint(zhHints: readonly string[], enHints: readonly string[]): void {
  expect(zhHints.length).toBeGreaterThanOrEqual(1);
  expect(enHints.length).toBeGreaterThanOrEqual(1);
  const zhText = zhHints.join(" ");
  const enText = enHints.join(" ");
  expect(zhText).not.toBe(enText);
  expect(CJK_PATTERN.test(zhText)).toBe(true);
  expect(CJK_PATTERN.test(enText)).toBe(false);
  expect(zhText).toMatch(/tailscale|ts\.net/iu);
  expect(enText).toMatch(/tailscale|ts\.net/iu);
}

function waitForListening(child: ChildProcessByStdio<null, Readable, Readable>): Promise<string> {
  let output = "";
  return new Promise((done, fail) => {
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\//u.exec(output);
      if (match?.[1] !== undefined) done(match[1]);
    });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.once("error", fail);
    child.once("exit", (code) => { fail(new Error(`server exited early (${String(code)}): ${output}`)); });
  });
}

async function startRealServerProcess(params: {
  readonly root: string;
  readonly installAppBin: boolean;
}): Promise<{ readonly baseUrl: string; readonly port: number; readonly pid: number; readonly orcaHome: string }> {
  const entry = await resolveServerEntryPath({});
  if (entry === null) throw new Error("server entry not found");
  const orcaHome = join(params.root, "orca-home");
  const emptyPath = join(params.root, "empty-path");
  const appDir = join(params.root, "fake-app");
  for (const dir of [join(orcaHome, "config"), emptyPath, appDir]) await mkdir(dir, { recursive: true });
  await writeFile(join(orcaHome, "config", "config.toml"), "[tailscale]\nrefresh_seconds = 1\n", "utf8");
  const hcBin = join(params.root, "fake-hc");
  await writeNodeWrapper(hcBin, join(params.root, "fake-hc.mjs"), fakeHcSource());
  const appBin = join(appDir, "tailscale");
  if (params.installAppBin) {
    await writeNodeWrapper(appBin, join(appDir, "tailscale.mjs"), fakeTailscaleAppSource());
  }
  const child = spawn(process.execPath, [entry], {
    env: {
      PATH: emptyPath, HOME: join(params.root, "home"), ORCA_HOME: orcaHome, ORCA_PORT: "0",
      ORCA_HC_BIN: hcBin, ORCA_TAILSCALE_APP_BIN: appBin,
      HC_SESSION: `orca-svc-hint-660-${String(process.pid)}`,
      XDG_RUNTIME_DIR: join(params.root, "xdg-rt"), XDG_DATA_HOME: join(params.root, "xdg-data"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((done) => { child.once("exit", () => { done(); }); });
    }
  });
  const baseUrl = await waitForListening(child);
  const health = parseJson(await (await fetch(`${baseUrl}/health`)).text(), HealthPidSchema);
  return { baseUrl, port: Number(new URL(baseUrl).port), pid: health.pid, orcaHome };
}

it("标准 5：后台 /health 报告未能识别 ts.net 名字（含 pending 落定及四种不可用原因）时，orca service install 退出码为 0 且 hints 含中英文 i18n 提示；ready 时无该提示", async () => {
  const root = await makeTempRoot();
  const [homeDir, orcaHome] = [join(root, "home"), join(root, "orca-home")];
  const reasons = ["not_installed", "not_running", "invalid_json", "missing_dns_name"] as const;

  for (const reason of reasons) {
    const runForLang = (lang: "zh-CN" | "en") => {
      let probeCount = 0;
      const adapter = createFakeDarwinAdapter({
        serverPid: 3100,
        fetchHealth: () => {
          probeCount += 1;
          const tailscaleHost = probeCount === 1 ? { status: "pending" } : { status: "unavailable", reason };
          return Promise.resolve(
            new Response(
              JSON.stringify({ ok: true, shuttingDown: false, contractVersion: "test-v1", pid: 3100, startedAt: "2026-12-16T00:00:00.000Z", tailscaleHost }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        },
      });
      return runInstall({ lang, orcaHome, homeDir, adapter, serviceName: `orca-ts-${reason}` });
    };
    const [zhRes, enRes] = await Promise.all([runForLang("zh-CN"), runForLang("en")]);
    expect(zhRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(enRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    assertBilingualTailscaleHint(zhRes.parsed.hints, enRes.parsed.hints);
  }

  for (const lang of ["zh-CN", "en"] as const) {
    const readyAdapter = createFakeDarwinAdapter({
      serverPid: 3200,
      fetchHealth: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, shuttingDown: false, contractVersion: "test-v1", pid: 3200, startedAt: "2026-12-16T00:00:00.000Z", tailscaleHost: { status: "ready" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
    });
    const readyRes = await runInstall({ lang, orcaHome, homeDir, adapter: readyAdapter, serviceName: "orca-ts-ready" });
    expect(readyRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(readyRes.parsed.hints).toEqual([]);
  }
});

it("标准 5：连到真实后台在两处均找不到 tailscale 时，orca service install 退出码为 0 且 hints 含中英文 i18n 提示；真实后台认出 ts.net 名字后 hints 无该提示", async () => {
  const missingRoot = await makeTempRoot();
  const missingSrv = await startRealServerProcess({ root: missingRoot, installAppBin: false });
  const zhMissing = await runInstall({
    lang: "zh-CN", orcaHome: missingSrv.orcaHome, homeDir: join(missingRoot, "home"),
    adapter: createFakeDarwinAdapter({ serverPid: missingSrv.pid, fetchHealth: (req) => fetch(req), useRealClock: true }),
    serviceName: "orca-real-missing", port: missingSrv.port,
  });
  const enMissing = await runInstall({
    lang: "en", orcaHome: missingSrv.orcaHome, homeDir: join(missingRoot, "home"),
    adapter: createFakeDarwinAdapter({ serverPid: missingSrv.pid, fetchHealth: (req) => fetch(req), useRealClock: true }),
    serviceName: "orca-real-missing", port: missingSrv.port,
  });
  expect(zhMissing.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(enMissing.exitCode).toBe(CLI_EXIT_CODES.OK);
  assertBilingualTailscaleHint(zhMissing.parsed.hints, enMissing.parsed.hints);
  const host = hostname().trim();
  expect(zhMissing.parsed.hints.join(" ")).not.toContain(missingRoot);
  expect(enMissing.parsed.hints.join(" ")).not.toContain(missingRoot);
  expect(host.length >= 4 && zhMissing.parsed.hints.join(" ").includes(host)).toBe(false);

  const readyRoot = await makeTempRoot();
  const readySrv = await startRealServerProcess({ root: readyRoot, installAppBin: true });
  await expect
    .poll(async () => parseJson(await (await fetch(`${readySrv.baseUrl}/health`)).text(), HealthPidSchema).tailscaleHost?.status, { timeout: 6_000 })
    .toBe("ready");
  const readyRes = await runInstall({
    lang: "zh-CN", orcaHome: readySrv.orcaHome, homeDir: join(readyRoot, "home"),
    adapter: createFakeDarwinAdapter({ serverPid: readySrv.pid, fetchHealth: (req) => fetch(req), useRealClock: true }),
    serviceName: "orca-real-ready", port: readySrv.port,
  });
  expect(readyRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(readyRes.parsed.hints).toEqual([]);
});

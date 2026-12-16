import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, formatPairingShortCode, parseJson } from "@orca-board/contract";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type Locator, type Page, type Response } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { findExternalRequestUrls } from "./board-devices-page-test-fixture.ts";
import { decodeRenderedQr, findVisibleQrCandidates } from "./board-devices-qr-decode-test-fixture.ts";
import { openDevicePage } from "./board-pairing-page-test-fixture.ts";
import { waitForSignedIn } from "./board-pwa-shell-test-fixture.ts";
import { createSeg3E2eFixture } from "./board-seg3-test-fixture.ts";
import { api, createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #640 验收测试：加新设备二维码改用后台认出的 ts.net HTTPS 地址，未认出时不出码并说明。
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const CLI_BIN = resolve(import.meta.dirname, "../../cli/src/bin.ts");
const TEST_DNS_HOST = "m1.tailnet.example";
const TEST_DNS_NAME = `${TEST_DNS_HOST}.`;
const CLOCK_START_MS = Date.parse("2026-12-16T08:00:00.000Z");
const DEVICES_ENTRY_NAME = /设备|devices/iu;
const ADD_DEVICE_BUTTON_NAME = /加新设备|添加设备|配对新设备|新增设备|add device|pair.*device|new device/iu;
const HAN_RE = /\p{Script=Han}/u;
const ACTION_HINT_RE = /tailscale|orca\s+(?:tailscale|pair)/iu;
const UNAVAILABLE_REASON_RE: Readonly<Record<"zh-CN" | "en", RegExp>> = {
  "zh-CN": /打不开|无法打开|不能打开|没法打开|无法访问|连不上|扫不了|无法扫码|不可用|未就绪|未识别|未配置|无法生成|不出二维码|暂不显示|暂不支持/u,
  en: /cannot|can't|won't|wouldn't|couldn't|unable|unavailable|not available|not ready|isn't ready|unreachable|not reachable|not configured|not set up|not detected|no qr|doesn't work|hidden/iu,
};

const RawCreatePairingSchema = z.looseObject({ code: z.string(), shortCode: z.string(), boardUrl: z.string().nullable().optional() });
type RawCreatePairing = z.infer<typeof RawCreatePairingSchema>;
const CallRecordSchema = z.strictObject({ argv: z.array(z.string()), port: z.number().int().nullable() });
const PtyResultSchema = z.strictObject({ exitCode: z.number().int(), output: z.string() });

const PTY_DRIVER =
  "import json,os,pty,select,subprocess,sys,time\n" +
  "tr,cmd=sys.argv[1],sys.argv[2:]\n" +
  "m,s=pty.openpty();p=subprocess.Popen(cmd,stdin=s,stdout=s,stderr=s,close_fds=True);os.close(s)\n" +
  "c,q,dl=[],False,time.time()+10\n" +
  "while time.time()<dl:\n" +
  " if select.select([m],[],[],0.05)[0]:\n" +
  "  try: d=os.read(m,4096)\n" +
  "  except OSError: break\n" +
  "  if not d: break\n" +
  "  c.append(d);b=b''.join(c);i=b.find(tr.encode())\n" +
  "  if not q and i>=0 and b'\\n' in b[i:]: q=True;os.write(m,b'q')\n" +
  " if p.poll() is not None: break\n" +
  "os.close(m);sys.stdout.write(json.dumps({'exitCode':p.wait(timeout=3),'output':b''.join(c).decode('utf-8','replace')}))";

type FakeTailscaleScenario =
  | { readonly kind: "ready"; readonly httpsPort: 443 | 8443 }
  | { readonly kind: "not_installed" | "not_running" | "magic_dns_disabled" | "https_disabled" | "serve_not_configured" | "serve_wrong_port" | "funnel_enabled" };

interface TestServerHandle {
  readonly rootDir: string;
  readonly server: RunningServer;
  readonly tsBinDir: string;
  readonly callsFile: string;
}

const cleanups: Array<() => Promise<void> | void> = [];
let sharedRootDir = "";
let sharedBoardDistDir = "";
let sharedBrowser: Browser | null = null;

beforeAll(async () => {
  sharedRootDir = mkdtempSync(join(tmpdir(), "orca-qr-ts-640-shared-"));
  sharedBoardDistDir = join(sharedRootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: sharedBoardDistDir, emptyOutDir: true } });
  const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
  sharedBrowser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

afterAll(async () => {
  if (sharedBrowser !== null) await sharedBrowser.close();
  if (sharedRootDir.length > 0) rmSync(sharedRootDir, { recursive: true, force: true });
});

function buildFakeTailscaleScript(scenario: FakeTailscaleScenario, portFile: string, callsFile: string): string {
  return `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const port = existsSync(${JSON.stringify(portFile)}) ? Number.parseInt(readFileSync(${JSON.stringify(portFile)}, "utf8").trim(), 10) : null;
const sc = ${JSON.stringify(scenario)};
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ argv, port: Number.isInteger(port) ? port : null }) + "\\n");
if (argv[0] === "status" && argv[1] === "--json") {
  const b = { BackendState: "Running", MagicDNSSuffix: "tailnet.example", CurrentTailnet: { MagicDNSEnabled: true }, CertDomains: [${JSON.stringify(TEST_DNS_HOST)}], Self: { DNSName: ${JSON.stringify(TEST_DNS_NAME)} } };
  if (sc.kind === "not_running") b.BackendState = "NeedsLogin";
  if (sc.kind === "magic_dns_disabled") { b.MagicDNSSuffix = ""; b.CurrentTailnet = { MagicDNSEnabled: false }; }
  if (sc.kind === "https_disabled") b.CertDomains = [];
  process.stdout.write(JSON.stringify(b) + "\\n"); process.exit(0);
}
if (argv[0] === "serve" && argv[1] === "status" && argv[2] === "--json") {
  if (!Number.isInteger(port) || sc.kind === "serve_not_configured") { process.stdout.write("{}\\n"); process.exit(0); }
  const hp = sc.kind === "ready" ? String(sc.httpsPort) : "443";
  const tp = sc.kind === "serve_wrong_port" ? (port >= 65535 ? port - 1 : port + 1) : port;
  const key = ${JSON.stringify(TEST_DNS_HOST)} + ":" + hp;
  const out = { TCP: { [hp]: { HTTPS: true } }, Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:" + String(tp) } } } } };
  if (sc.kind === "funnel_enabled") out.AllowFunnel = { [key]: true };
  process.stdout.write(JSON.stringify(out) + "\\n"); process.exit(0);
}
process.exit(99);
`;
}

async function startTailscaleServer(scenario: FakeTailscaleScenario, withBoard: boolean): Promise<TestServerHandle> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-qr-ts-640-"));
  cleanups.push(() => { rmSync(rootDir, { recursive: true, force: true }); });
  const tsBinDir = join(rootDir, "ts-bin");
  mkdirSync(tsBinDir, { recursive: true });
  const tsBin = join(tsBinDir, "tailscale");
  const portFile = join(rootDir, "server-port.txt");
  const callsFile = join(rootDir, "ts-calls.jsonl");
  if (scenario.kind !== "not_installed") {
    writeFileSync(tsBin, buildFakeTailscaleScript(scenario, portFile, callsFile), { encoding: "utf8", mode: 0o755 });
    chmodSync(tsBin, 0o755);
  }
  const fixture = withBoard ? createSeg3E2eFixture(rootDir) : null;
  const orcaHome = fixture !== null ? fixture.orcaHome : join(rootDir, "orca-home");
  mkdirSync(join(orcaHome, "config"), { recursive: true });
  writeFileSync(join(orcaHome, "config", "config.toml"), "[tailscale]\nrefresh_seconds = 1\n", "utf8");
  const minDist = join(rootDir, "min-dist");
  mkdirSync(minDist, { recursive: true });
  writeFileSync(join(minDist, "index.html"), "<!doctype html><title>shell 640</title>\n", "utf8");
  const env: Record<string, string | undefined> = {
    PATH: process.env["PATH"], ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tsBin,
    ...(fixture !== null ? { ORCA_HC_BIN: fixture.fakeHcBin } : {}),
    HC_SESSION: "isolated-qr-tailscale-640",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  const server = await bootWithBoardClock(
    (now) => startServer({
      boardDistDir: withBoard ? sharedBoardDistDir : minDist,
      ...(fixture !== null ? { sessionLocator: fixture.sessionLocator } : { herdrClient: createStubHerdrClient() }),
      now, configOptions: { env, homeDir: orcaHome },
    }),
    () => new Date(CLOCK_START_MS),
  );
  cleanups.push(() => server.stop());
  writeFileSync(portFile, `${String(server.port)}\n`, "utf8");
  return { rootDir, server, tsBinDir, callsFile };
}

async function postPairingRaw(server: RunningServer): Promise<RawCreatePairing> {
  const res = await api(server, "POST", "/pairing", { token: server.ownerToken, body: {} });
  expect(res.status, `POST /api/pairing failed: ${res.text}`).toBe(200);
  return parseJson(res.text, RawCreatePairingSchema);
}

function countCallsWithPort(callsFile: string, cmd: "status" | "serve", expectedPort: number): number {
  if (!existsSync(callsFile)) return 0;
  return readFileSync(callsFile, "utf8").split("\n").filter((l) => l.length > 0)
    .map((l) => parseJson(l, CallRecordSchema)).filter((r) => r.argv[0] === cmd && r.port === expectedPort).length;
}

function sendHostStatus(server: RunningServer, host: string, path: string, headers?: Readonly<Record<string, string>>): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: server.port, path, method: "GET", setHost: false, headers: { host, ...(headers ?? {}) } },
      (res) => { res.resume(); res.on("end", () => { resolvePromise(res.statusCode ?? 0); }); },
    );
    req.once("error", rejectPromise);
    req.end();
  });
}

async function bothHostStatus(server: RunningServer, host: string): Promise<string> {
  const shell = await sendHostStatus(server, host, "/");
  const apiCode = await sendHostStatus(server, host, "/api/agents", {
    authorization: `Bearer ${server.ownerToken}`,
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
  });
  return `${String(shell)}/${String(apiCode)}`;
}

function runOrcaPairBoardUrl(rootDir: string, server: RunningServer, tsBinDir: string): Promise<string> {
  const cliHome = join(rootDir, "cli-home");
  mkdirSync(join(cliHome, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(cliHome, "config", "owner-credential.json"), `${JSON.stringify({ token: server.ownerToken })}\n`, { mode: 0o600 });
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("python3", ["-c", PTY_DRIVER, TEST_DNS_HOST, process.execPath, CLI_BIN, "pair"], {
      env: { PATH: `${tsBinDir}:${process.env["PATH"] ?? ""}`, HOME: cliHome, ORCA_HOME: cliHome, ORCA_URL: server.baseUrl, ORCA_TAILSCALE_BIN: join(tsBinDir, "tailscale") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errOut.push(chunk));
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if ((code ?? 1) !== 0) { rejectPromise(new Error(`PTY driver exited with ${String(code)}: ${Buffer.concat(errOut).toString("utf8")}`)); return; }
      const pty = parseJson(Buffer.concat(out).toString("utf8"), PtyResultSchema);
      if (pty.exitCode !== 0) { rejectPromise(new Error(`orca pair exited ${String(pty.exitCode)}: ${pty.output}`)); return; }
      const matched = new RegExp(`https://${TEST_DNS_HOST.replaceAll(".", "\\.")}(?::\\d+)?`, "u").exec(pty.output);
      if (matched === null) { rejectPromise(new Error(`orca pair output missing boardUrl: ${pty.output}`)); return; }
      resolvePromise(matched[0]);
    });
  });
}

function extractCountdownSeconds(text: string): number | null {
  const mmss = /\b(\d{1,2})\s*:\s*(\d{2})\b/u.exec(text);
  if (mmss !== null) return Number.parseInt(mmss[1] ?? "0", 10) * 60 + Number.parseInt(mmss[2] ?? "0", 10);
  const onlySec = /(\d+)\s*(?:秒|sec(?:ond)?s?|s)\b/iu.exec(text);
  return onlySec !== null ? Number.parseInt(onlySec[1] ?? "0", 10) : null;
}

async function openAddDeviceFromLoopback(server: RunningServer, locale: "zh-CN" | "en"): Promise<{
  readonly page: Page; readonly panel: Locator; readonly created: RawCreatePairing;
  readonly requestUrls: () => readonly string[]; readonly close: () => Promise<void>;
}> {
  if (sharedBrowser === null) throw new Error("sharedBrowser not initialized");
  const handle = await openDevicePage(sharedBrowser, "desktop_chrome", { locale });
  const requestUrls: string[] = [];
  const pairings: RawCreatePairing[] = [];
  const pendingReads: Promise<void>[] = [];
  const recordPairing = async (res: Response): Promise<void> => { pairings.push(parseJson(await res.text(), RawCreatePairingSchema)); };
  handle.page.on("request", (req) => { requestUrls.push(req.url()); });
  handle.page.on("response", (res) => {
    if (res.request().method() === "POST" && new URL(res.url()).pathname === `${API_PREFIX}/pairing` && res.status() === 200) {
      pendingReads.push(recordPairing(res));
    }
  });
  const code = await mintBoardPairingCode(server);
  await handle.page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await waitForSignedIn(handle.page);
  const entry = handle.page.getByRole("button", { name: DEVICES_ENTRY_NAME })
    .or(handle.page.getByRole("link", { name: DEVICES_ENTRY_NAME }))
    .or(handle.page.getByRole("tab", { name: DEVICES_ENTRY_NAME })).first();
  await entry.click();
  await handle.page.getByRole("button", { name: ADD_DEVICE_BUTTON_NAME }).first().click();
  await expect.poll(async () => { await Promise.all(pendingReads); return pairings.length; }, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  const created = pairings[0];
  if (created === undefined) throw new Error("missing browser pairing response");
  const panel = handle.page.getByTestId("add-device-panel");
  await panel.waitFor({ state: "visible", timeout: 5_000 });
  return { page: handle.page, panel, created, requestUrls: () => [...requestUrls], close: handle.close };
}

it.each([
  { httpsPort: 443 as const, expectedBoardUrl: `https://${TEST_DNS_HOST}` },
  { httpsPort: 8443 as const, expectedBoardUrl: `https://${TEST_DNS_HOST}:8443` },
])("验收标准 1、3（HTTPS 端口 $httpsPort）：127.0.0.1 打开看板时 POST /api/pairing 返回 $expectedBoardUrl 与 orca pair 一致，二维码真像素解码指向该地址且零外部请求", async ({ httpsPort, expectedBoardUrl }) => {
  const env = await startTailscaleServer({ kind: "ready", httpsPort }, true);
  await expect.poll(async () => (await postPairingRaw(env.server)).boardUrl, {
    message: `等待 POST /api/pairing 返回 boardUrl=${expectedBoardUrl}`,
    timeout: 6_000,
    interval: 100,
  }).toBe(expectedBoardUrl);
  const cliBoardUrl = await runOrcaPairBoardUrl(env.rootDir, env.server, env.tsBinDir);
  expect(cliBoardUrl, "与 orca pair 产出的 HTTPS 地址完全一致").toBe(expectedBoardUrl);

  const ui = await openAddDeviceFromLoopback(env.server, "zh-CN");
  try {
    expect(ui.created.boardUrl).toBe(expectedBoardUrl);
    const qr = await decodeRenderedQr(ui.panel);
    expect(qr.decoded, "二维码真像素解码严格等于 <boardUrl>/#code=<一次性码>").toBe(`${expectedBoardUrl}/#code=${ui.created.code}`);
    expect(qr.decoded).not.toContain("127.0.0.1");
    expect(qr.decoded).not.toContain(`:${String(env.server.port)}`);
    expect(findExternalRequestUrls(ui.requestUrls(), env.server.baseUrl), "全程零看板 origin 以外的网络请求").toEqual([]);
  } finally {
    await ui.close();
  }
});

it("验收标准 2（API）：Tailscale 未装、未运行、MagicDNS/HTTPS 未开、未配 serve、转发到错误端口或开启 Funnel 时，POST /api/pairing 一律返回 boardUrl: null", async () => {
  const notInstalled = await startTailscaleServer({ kind: "not_installed" }, false);
  expect((await postPairingRaw(notInstalled.server)).boardUrl, "not_installed: boardUrl 应为 null").toBeNull();
  const polledFailures: readonly { readonly scenario: FakeTailscaleScenario; readonly expectServe: boolean }[] = [
    { scenario: { kind: "not_running" }, expectServe: false }, { scenario: { kind: "magic_dns_disabled" }, expectServe: false },
    { scenario: { kind: "https_disabled" }, expectServe: false }, { scenario: { kind: "serve_not_configured" }, expectServe: true },
    { scenario: { kind: "serve_wrong_port" }, expectServe: true }, { scenario: { kind: "funnel_enabled" }, expectServe: true },
  ];
  await Promise.all(polledFailures.map(async ({ scenario, expectServe }) => {
    const env = await startTailscaleServer(scenario, false);
    await expect.poll(() => {
      const statuses = countCallsWithPort(env.callsFile, "status", env.server.port);
      return statuses >= 2 && (!expectServe || countCallsWithPort(env.callsFile, "serve", env.server.port) >= 1);
    }, { message: `${scenario.kind}: 等待带实际端口的探测周期完成`, timeout: 6_000, interval: 100 }).toBe(true);
    expect((await postPairingRaw(env.server)).boardUrl, `${scenario.kind}: 探测后 boardUrl 应为 null`).toBeNull();
  }));
});

it.each(["zh-CN", "en"] as const)("验收标准 2（看板 %s）：未就绪时从 127.0.0.1 点加新设备不出二维码、显示对应语言说明，并保留 8 位短码与倒计时", async (locale) => {
  const env = await startTailscaleServer({ kind: "not_installed" }, true);
  const ui = await openAddDeviceFromLoopback(env.server, locale);
  try {
    expect(ui.created.boardUrl, "未就绪时 POST /api/pairing 返回 boardUrl: null").toBeNull();
    const formattedShort = formatPairingShortCode(ui.created.shortCode);
    await expect.poll(async () => (await ui.panel.innerText()).includes(formattedShort), { timeout: 5_000 }).toBe(true);
    expect(await ui.panel.getByTestId("pairing-qr-svg").count(), "页面不渲染 pairing-qr-svg").toBe(0);
    expect(await findVisibleQrCandidates(ui.panel), "可见二维码候选数应为 0").toHaveLength(0);
    const panelText = await ui.panel.innerText();
    const countdown = extractCountdownSeconds(panelText);
    expect(countdown, "未就绪时仍显示有效倒计时").not.toBeNull();
    expect(countdown ?? 0).toBeGreaterThan(0);
    expect(countdown ?? 999).toBeLessThanOrEqual(180);
    expect(panelText, "说明无法扫码的原因").toMatch(UNAVAILABLE_REASON_RE[locale]);
    expect(panelText, "说明后续检查或处理方式").toMatch(ACTION_HINT_RE);
    expect(HAN_RE.test(panelText), "中英文均走 i18n，英文界面不含汉字").toBe(locale === "zh-CN");
  } finally {
    await ui.close();
  }
});

it("验收标准 3（Host 白名单不退化）：仅 status --json 认出 dnsName 而未配 tailscale serve 时，Host 放行该域名且 POST /api/pairing 返回 boardUrl: null", async () => {
  const env = await startTailscaleServer({ kind: "serve_not_configured" }, false);
  await expect.poll(() => bothHostStatus(env.server, TEST_DNS_HOST), { timeout: 6_000, interval: 100 }).toBe("200/200");
  expect(await bothHostStatus(env.server, "m2.tailnet.example")).toBe("403/403");
  expect((await postPairingRaw(env.server)).boardUrl, "未配 serve 时 boardUrl 必须为 null").toBeNull();
  await expect.poll(() => countCallsWithPort(env.callsFile, "status", env.server.port) >= 2 && countCallsWithPort(env.callsFile, "serve", env.server.port) >= 1, { timeout: 6_000, interval: 100 }).toBe(true);
  expect((await postPairingRaw(env.server)).boardUrl).toBeNull();
});

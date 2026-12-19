import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { RectSchema, type Rect } from "./ios-sim-checks.ts";
import { writeWdaStamp, type IosSimEnvResult } from "./ios-sim-env.ts";

type ReadyEnv = Extract<IosSimEnvResult, { readonly ok: true }>;

const WebDriverResponseSchema = z.object({ value: z.unknown() });
const SessionValueSchema = z.object({ sessionId: z.string().min(1) });
const ElementIdSchema = z.object({ "element-6066-11e4-a52e-4f735466cecf": z.string().min(1) });
const StringArraySchema = z.array(z.string());
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function pauseBriefly(ms: number): void {
  Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

export async function pollUntil<T>(
  deadlineMs: number,
  intervalMs: number,
  probe: () => Promise<T | null>,
): Promise<T | null> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const found = await probe();
    if (found !== null) return found;
    if (Date.now() >= deadline) return null;
    pauseBriefly(Math.min(intervalMs, Math.max(10, deadline - Date.now())));
  }
}

async function findFreeLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    srv.once("error", rejectPromise);
    srv.listen(0, "127.0.0.1", () => { resolvePromise(); });
  });
  const addr = srv.address();
  await new Promise<void>((resolvePromise) => { srv.close(() => { resolvePromise(); }); });
  if (addr === null || typeof addr === "string") {
    throw new Error("无法分配空闲回环端口给 Appium。");
  }
  return addr.port;
}

function sendWdRequest(
  port: number,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  timeoutMs = 90_000,
): Promise<{ readonly statusCode: number; readonly text: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        timeout: timeoutMs,
        headers:
          payload !== undefined
            ? { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) }
            : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
        res.on("end", () => {
          resolvePromise({ statusCode: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("timeout", () => { req.destroy(new Error(`Appium 请求超时：${method} ${path}`)); });
    req.on("error", rejectPromise);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function waitForChildReady(
  child: ChildProcess,
  label: string,
  timeoutMs: number,
  isReady: (outputBuffer: string) => boolean,
): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs);
  let outputBuffer = "";
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (err !== undefined) rejectPromise(err);
      else resolvePromise();
    };
    const onAbort = (): void => { finish(new Error(`等待 ${label} 就绪超时（${String(timeoutMs)}ms）：${outputBuffer.slice(-500)}`)); };
    const onChunk = (chunk: Buffer): void => {
      outputBuffer = `${outputBuffer}${chunk.toString("utf8")}`.slice(-8_000);
      if (isReady(outputBuffer)) finish();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.once("error", (err) => { finish(new Error(`启动 ${label} 进程失败：${err.message}`)); });
    child.once("exit", (code) => { finish(new Error(`${label} 在就绪前退出（code=${String(code)}）：${outputBuffer.slice(-500)}`)); });
  });
}

export async function waitForChildExit(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const signal = AbortSignal.timeout(timeoutMs);
  await new Promise<void>((resolvePromise) => {
    const done = (): void => {
      signal.removeEventListener("abort", done);
      child.off("close", done);
      resolvePromise();
    };
    signal.addEventListener("abort", done, { once: true });
    child.once("close", done);
  });
}

function bootSimulatorIfNeeded(udid: string, currentState: string): boolean {
  if (currentState === "Booted") return false;
  const boot = spawnSync("xcrun", ["simctl", "boot", udid], { encoding: "utf8", timeout: 60_000 });
  if (boot.status !== 0 && !boot.stderr.includes("Unable to boot device in current state: Booted")) {
    throw new Error(`启动 iOS 模拟器失败：${boot.stderr.trim()}`);
  }
  const status = spawnSync("xcrun", ["simctl", "bootstatus", udid, "-b"], { encoding: "utf8", timeout: 120_000 });
  if (status.status !== 0) {
    throw new Error(`等待 iOS 模拟器就绪失败：${status.stderr.trim()}`);
  }
  return true;
}

function shutdownSimulator(udid: string): void {
  const res = spawnSync("xcrun", ["simctl", "shutdown", udid], { encoding: "utf8", timeout: 30_000 });
  if (res.status !== 0 && !res.stderr.includes("Unable to shutdown device in current state: Shutdown")) {
    process.stderr.write(`[verify:ios] warning: simctl shutdown failed (${udid}): ${res.stderr.trim()}\n`);
  }
}

export interface SafariSession {
  readonly udid: string;
  readonly captureScreenshot: (filePath: string) => void;
  readonly getContexts: () => Promise<readonly string[]>;
  readonly switchContext: (name: string) => Promise<void>;
  readonly switchToWebview: () => Promise<string>;
  readonly executeWebScript: <T>(script: string, schema: z.ZodType<T>) => Promise<T>;
  readonly findElements: (using: string, value: string) => Promise<readonly string[]>;
  readonly findNativePredicate: (predicate: string) => Promise<readonly string[]>;
  readonly getElementRect: (elementId: string) => Promise<Rect>;
  readonly clickElement: (elementId: string) => Promise<void>;
  readonly touchAndHold: (x: number, y: number, durationSec: number) => Promise<void>;
  readonly setOrientation: (orientation: "PORTRAIT" | "LANDSCAPE") => Promise<void>;
  readonly backgroundApp: (seconds: number) => Promise<void>;
  readonly close: () => Promise<void>;
}

async function wdCall<T>(
  port: number,
  method: "GET" | "POST" | "DELETE",
  path: string,
  schema: z.ZodType<T>,
  body?: unknown,
  timeoutMs = 90_000,
): Promise<T> {
  const res = await sendWdRequest(port, method, path, body, timeoutMs);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`WebDriver 错误 ${String(res.statusCode)} (${method} ${path}): ${res.text.slice(0, 500)}`);
  }
  return schema.parse(parseJson(res.text, WebDriverResponseSchema).value);
}

function captureSimulatorScreenshot(udid: string, filePath: string): void {
  const res = spawnSync("xcrun", ["simctl", "io", udid, "screenshot", filePath], { encoding: "utf8", timeout: 20_000 });
  if (res.status !== 0 || !existsSync(filePath)) {
    throw new Error(`截图失败：${res.stderr.trim()}`);
  }
}

function createSessionClient(params: {
  readonly port: number;
  readonly sessionId: string;
  readonly udid: string;
  readonly cleanup: () => Promise<void>;
}): SafariSession {
  const base = `/session/${encodeURIComponent(params.sessionId)}`;
  const post = (path: string, body: unknown): Promise<unknown> =>
    wdCall(params.port, "POST", `${base}${path}`, z.unknown(), body);
  const findElements = async (using: string, value: string): Promise<readonly string[]> =>
    (await wdCall(params.port, "POST", `${base}/elements`, z.array(ElementIdSchema), { using, value })).map(
      (item) => item[ELEMENT_KEY],
    );
  const getContexts = (): Promise<readonly string[]> => wdCall(params.port, "GET", `${base}/contexts`, StringArraySchema);
  const switchContext = async (name: string): Promise<void> => { await post("/context", { name }); };
  const switchToWebview = async (): Promise<string> => {
    const found = await pollUntil(10_000, 200, async () => {
      const ctx = (await getContexts()).find((name) => name.startsWith("WEBVIEW_"));
      return ctx ?? null;
    });
    if (found === null) throw new Error("未找到 Safari WEBVIEW 上下文。");
    await switchContext(found);
    return found;
  };
  return {
    udid: params.udid,
    captureScreenshot: (filePath) => { captureSimulatorScreenshot(params.udid, filePath); },
    getContexts,
    switchContext,
    switchToWebview,
    executeWebScript: <T>(script: string, schema: z.ZodType<T>): Promise<T> =>
      wdCall(params.port, "POST", `${base}/execute/sync`, schema, { script, args: [] }),
    findElements,
    findNativePredicate: (predicate) => findElements("-ios predicate string", predicate),
    getElementRect: (id) => wdCall(params.port, "GET", `${base}/element/${encodeURIComponent(id)}/rect`, RectSchema),
    clickElement: async (id) => { await post(`/element/${encodeURIComponent(id)}/click`, {}); },
    touchAndHold: async (x, y, duration) => {
      await post("/execute/sync", { script: "mobile: touchAndHold", args: [{ x, y, duration }] });
    },
    setOrientation: async (orientation) => { await post("/orientation", { orientation }); },
    backgroundApp: async (seconds) => {
      await post("/execute/sync", { script: "mobile: backgroundApp", args: [{ seconds }] });
    },
    close: params.cleanup,
  };
}

function buildCapabilities(readyEnv: ReadyEnv, initialUrl: string): Record<string, unknown> {
  return {
    capabilities: {
      alwaysMatch: {
        platformName: "iOS",
        "appium:automationName": "XCUITest",
        "appium:udid": readyEnv.simulator.udid,
        browserName: "Safari",
        "appium:derivedDataPath": readyEnv.wdaDerivedDataPath,
        ...(readyEnv.usePrebuiltWda ? { "appium:usePrebuiltWDA": true } : {}),
        "appium:safariInitialUrl": initialUrl,
        "appium:webviewConnectTimeout": 20_000,
        "appium:newCommandTimeout": 120,
        "appium:showXcodeLog": false,
        "appium:noReset": true,
      },
    },
  };
}

export type CleanupRegistrar = (fn: () => Promise<void>) => void;

const SESSION_CREATE_PREBUILT_TIMEOUT_MS = 120_000;
const SESSION_CREATE_BUILD_TIMEOUT_MS = 600_000;

function createProcessStopper(child: ChildProcess): () => Promise<void> {
  let stopped = false;
  return async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    child.kill("SIGTERM");
    await waitForChildExit(child, 5_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
}

export async function startSafariSession(
  readyEnv: ReadyEnv,
  initialUrl: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
  registerCleanup?: CleanupRegistrar,
): Promise<SafariSession> {
  let simShutdownDone = false;
  const shutdownIfNeeded = (): Promise<void> => {
    if (simShutdownDone) return Promise.resolve();
    simShutdownDone = true;
    shutdownSimulator(readyEnv.simulator.udid);
    return Promise.resolve();
  };
  const willBoot = readyEnv.simulator.state !== "Booted";
  if (willBoot) registerCleanup?.(shutdownIfNeeded);
  const bootedByUs = bootSimulatorIfNeeded(readyEnv.simulator.udid, readyEnv.simulator.state);
  if (!willBoot) simShutdownDone = true;
  const port = await findFreeLoopbackPort();
  const child = spawn(readyEnv.appiumBin, ["--address", "127.0.0.1", "--port", String(port), "--log-level", "info"], {
    env: { ...baseEnv, APPIUM_HOME: readyEnv.appiumDotHome }, stdio: ["ignore", "pipe", "pipe"],
  });
  const stopAppium = createProcessStopper(child);
  registerCleanup?.(stopAppium);
  let sessionId: string | null = null;
  let sessionDeleted = false;
  const deleteSession = async (): Promise<void> => {
    if (sessionDeleted || sessionId === null) return;
    sessionDeleted = true;
    await sendWdRequest(port, "DELETE", `/session/${encodeURIComponent(sessionId)}`, undefined, 15_000).catch((err: unknown) => {
      process.stderr.write(`[verify:ios] close session warning: ${err instanceof Error ? err.message : String(err)}\n`);
    });
  };
  const cleanup = async (): Promise<void> => { await deleteSession(); await stopAppium(); if (bootedByUs) await shutdownIfNeeded(); };
  try {
    await waitForChildReady(child, "Appium", 45_000, (buf) => buf.includes("Appium REST http interface listener started"));
    const timeoutMs = readyEnv.usePrebuiltWda ? SESSION_CREATE_PREBUILT_TIMEOUT_MS : SESSION_CREATE_BUILD_TIMEOUT_MS;
    const created = await wdCall(port, "POST", "/session", SessionValueSchema, buildCapabilities(readyEnv, initialUrl), timeoutMs);
    sessionId = created.sessionId;
    registerCleanup?.(deleteSession);
    writeWdaStamp(readyEnv.wdaDerivedDataPath, readyEnv.xcodeVersion, readyEnv.xcuitestVersion);
    return createSessionClient({ port, sessionId, udid: readyEnv.simulator.udid, cleanup });
  } catch (err: unknown) {
    await cleanup();
    throw err;
  }
}

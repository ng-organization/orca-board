import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { RectSchema, type Rect } from "./ios-sim-checks.ts";
import type { IosSimEnvResult } from "./ios-sim-env.ts";

type ReadyEnv = Extract<IosSimEnvResult, { readonly ok: true }>;

const WebDriverResponseSchema = z.object({ value: z.unknown() });
const SessionValueSchema = z.object({ sessionId: z.string().min(1) });
const ElementIdSchema = z.object({ "element-6066-11e4-a52e-4f735466cecf": z.string().min(1) });
const StringArraySchema = z.array(z.string());

const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

async function findFreeLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    srv.once("error", rejectPromise);
    srv.listen(0, "127.0.0.1", () => {
      resolvePromise();
    });
  });
  const addr = srv.address();
  await new Promise<void>((resolvePromise) => {
    srv.close(() => {
      resolvePromise();
    });
  });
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
            ? {
                "content-type": "application/json; charset=utf-8",
                "content-length": Buffer.byteLength(payload),
              }
            : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Appium 请求超时：${method} ${path}`));
    });
    req.on("error", rejectPromise);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

async function waitForAppiumReady(child: ChildProcess): Promise<void> {
  let stderrTail = "";
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (err !== undefined) rejectPromise(err);
      else resolvePromise();
    };
    const onChunk = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      if (text.includes("Appium REST http interface listener started")) {
        finish();
      }
      stderrTail = `${stderrTail}${text}`.slice(-2_000);
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.once("error", (err) => {
      finish(new Error(`启动 Appium 进程失败：${err.message}`));
    });
    child.once("exit", (code) => {
      finish(new Error(`Appium 在就绪前退出（code=${String(code)}）：${stderrTail}`));
    });
  });
}

function bootSimulatorIfNeeded(udid: string, currentState: string): boolean {
  if (currentState === "Booted") {
    return false;
  }
  const boot = spawnSync("xcrun", ["simctl", "boot", udid], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (boot.status !== 0 && !boot.stderr.includes("Unable to boot device in current state: Booted")) {
    throw new Error(`启动 iOS 模拟器失败：${boot.stderr.trim()}`);
  }
  const status = spawnSync("xcrun", ["simctl", "bootstatus", udid, "-b"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  if (status.status !== 0) {
    throw new Error(`等待 iOS 模拟器就绪失败：${status.stderr.trim()}`);
  }
  return true;
}

function shutdownSimulator(udid: string): void {
  spawnSync("xcrun", ["simctl", "shutdown", udid], {
    stdio: "ignore",
    timeout: 30_000,
  });
}

export interface SafariSession {
  readonly udid: string;
  readonly captureScreenshot: (filePath: string) => void;
  readonly navigate: (url: string) => Promise<void>;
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
): Promise<T> {
  const res = await sendWdRequest(port, method, path, body);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`WebDriver 错误 ${String(res.statusCode)} (${method} ${path}): ${res.text.slice(0, 500)}`);
  }
  const envelope = parseJson(res.text, WebDriverResponseSchema);
  return schema.parse(envelope.value);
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
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const webview = (await getContexts()).find((ctx) => ctx.startsWith("WEBVIEW_"));
      if (webview !== undefined) {
        await switchContext(webview);
        return webview;
      }
      await sendWdRequest(params.port, "GET", "/status", undefined, 5_000);
    }
    throw new Error("未找到 Safari WEBVIEW 上下文。");
  };
  return {
    udid: params.udid,
    captureScreenshot: (filePath) => { captureSimulatorScreenshot(params.udid, filePath); },
    navigate: async (url) => { await post("/url", { url }); },
    getContexts,
    switchContext,
    switchToWebview,
    executeWebScript: <T>(script: string, schema: z.ZodType<T>): Promise<T> =>
      wdCall(params.port, "POST", `${base}/execute/sync`, schema, { script, args: [] }),
    findElements,
    findNativePredicate: (predicate) => findElements("-ios predicate string", predicate),
    getElementRect: (id) => wdCall(params.port, "GET", `${base}/element/${encodeURIComponent(id)}/rect`, RectSchema),
    clickElement: async (id) => { await post(`/element/${encodeURIComponent(id)}/click`, {}); },
    touchAndHold: async (x, y, duration) => { await post("/execute/sync", { script: "mobile: touchAndHold", args: [{ x, y, duration }] }); },
    setOrientation: async (orientation) => { await post("/orientation", { orientation }); },
    backgroundApp: async (seconds) => { await post("/execute/sync", { script: "mobile: backgroundApp", args: [{ seconds }] }); },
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
        "appium:newCommandTimeout": 120,
        "appium:showXcodeLog": false,
        "appium:noReset": true,
      },
    },
  };
}

export async function startSafariSession(
  readyEnv: ReadyEnv,
  initialUrl: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Promise<SafariSession> {
  const bootedByUs = bootSimulatorIfNeeded(readyEnv.simulator.udid, readyEnv.simulator.state);
  const port = await findFreeLoopbackPort();
  const child = spawn(
    readyEnv.appiumBin,
    ["--address", "127.0.0.1", "--port", String(port), "--log-level", "info"],
    {
      env: { ...baseEnv, APPIUM_HOME: readyEnv.appiumDotHome },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let sessionId: string | null = null;
  let closed = false;
  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (sessionId !== null) {
      await sendWdRequest(port, "DELETE", `/session/${encodeURIComponent(sessionId)}`, undefined, 15_000).catch(
        (err: unknown) => {
          process.stderr.write(`[verify:ios] close session warning: ${err instanceof Error ? err.message : String(err)}\n`);
        },
      );
    }
    child.kill("SIGTERM");
    if (bootedByUs) {
      shutdownSimulator(readyEnv.simulator.udid);
    }
  };
  try {
    await waitForAppiumReady(child);
    const created = await wdCall(port, "POST", "/session", SessionValueSchema, buildCapabilities(readyEnv, initialUrl));
    sessionId = created.sessionId;
    return createSessionClient({ port, sessionId, udid: readyEnv.simulator.udid, cleanup });
  } catch (err: unknown) {
    await cleanup();
    throw err;
  }
}

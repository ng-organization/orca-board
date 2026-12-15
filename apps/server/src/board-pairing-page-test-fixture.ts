import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  API_PREFIX,
  type CreatePairingOutput,
} from "@orca-board/contract";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
import {
  CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { createSeg3E2eFixture } from "./board-seg3-test-fixture.ts";
import { byCode, createPairingOk, exchangeNow } from "./device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const CLOCK_START_MS = Date.parse("2026-12-15T08:00:00.000Z");
const RATE_LIMIT_GAP_MS = 1_100;

export type DeviceProfileId =
  | "iphone_safari"
  | "ipad_safari"
  | "iphone_standalone"
  | "android_chrome"
  | "desktop_chrome";

interface DeviceProfileSpec {
  readonly userAgent: string;
  readonly hasTouch: boolean;
  readonly maxTouchPoints: number;
  readonly platform: string;
  readonly standalone: boolean;
  readonly viewport: { readonly width: number; readonly height: number };
}

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const MAC_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEVICE_PROFILES: Readonly<Record<DeviceProfileId, DeviceProfileSpec>> = {
  iphone_safari: {
    userAgent: IPHONE_UA, hasTouch: true, maxTouchPoints: 5,
    platform: "iPhone", standalone: false, viewport: { width: 390, height: 844 },
  },
  ipad_safari: {
    userAgent: MAC_SAFARI_UA, hasTouch: true, maxTouchPoints: 5,
    platform: "MacIntel", standalone: false, viewport: { width: 820, height: 1180 },
  },
  iphone_standalone: {
    userAgent: IPHONE_UA, hasTouch: true, maxTouchPoints: 5,
    platform: "iPhone", standalone: true, viewport: { width: 390, height: 844 },
  },
  android_chrome: {
    userAgent: ANDROID_UA, hasTouch: true, maxTouchPoints: 5,
    platform: "Linux armv81", standalone: false, viewport: { width: 390, height: 844 },
  },
  desktop_chrome: {
    userAgent: DESKTOP_CHROME_UA, hasTouch: false, maxTouchPoints: 0,
    platform: "MacIntel", standalone: false, viewport: { width: 1280, height: 800 },
  },
};

export interface DevicePageHandle {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly bearerTokens: () => readonly string[];
  readonly exchangeRequests: () => readonly { readonly method: string; readonly body: string }[];
  readonly apiStatuses: () => readonly { readonly path: string; readonly status: number }[];
  readonly close: () => Promise<void>;
}

export interface OpenDevicePageOptions {
  readonly locale?: "zh-CN" | "en";
  readonly viewport?: { readonly width: number; readonly height: number };
}

function buildDeviceInitScript(spec: DeviceProfileSpec): string {
  return `(() => {
    Object.defineProperty(navigator, "maxTouchPoints", { get: () => ${String(spec.maxTouchPoints)}, configurable: true });
    Object.defineProperty(navigator, "platform", { get: () => ${JSON.stringify(spec.platform)}, configurable: true });
    Object.defineProperty(navigator, "standalone", { get: () => ${String(spec.standalone)}, configurable: true });
    const origMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      if (/display-mode\\s*:\\s*standalone/i.test(query)) {
        return {
          matches: ${String(spec.standalone)}, media: query, onchange: null,
          addListener: () => {}, removeListener: () => {},
          addEventListener: () => {}, removeEventListener: () => {},
          dispatchEvent: () => false,
        };
      }
      return origMatchMedia(query);
    };
  })();`;
}

export async function openDevicePage(
  browser: Browser,
  profile: DeviceProfileId,
  options: OpenDevicePageOptions = {},
): Promise<DevicePageHandle> {
  const spec = DEVICE_PROFILES[profile];
  const context = await browser.newContext({
    userAgent: spec.userAgent,
    hasTouch: spec.hasTouch,
    viewport: options.viewport ?? { ...spec.viewport },
    locale: options.locale ?? "zh-CN",
  });
  await context.addInitScript({ content: buildDeviceInitScript(spec) });
  const page = await context.newPage();
  const tokens: string[] = [];
  const exchanges: Array<{ readonly method: string; readonly body: string }> = [];
  const statuses: Array<{ readonly path: string; readonly status: number }> = [];
  page.on("request", (req) => {
    const auth = req.headers()["authorization"];
    if (auth?.startsWith("Bearer ") === true) {
      const token = auth.slice("Bearer ".length);
      if (!tokens.includes(token)) tokens.push(token);
    }
    if (new URL(req.url()).pathname === `${API_PREFIX}/pairing/exchange`) {
      exchanges.push({ method: req.method(), body: req.postData() ?? "" });
    }
  });
  page.on("response", (res) => {
    const { pathname } = new URL(res.url());
    if (pathname.startsWith(`${API_PREFIX}/`)) statuses.push({ path: pathname, status: res.status() });
  });
  return {
    context, page,
    bearerTokens: () => [...tokens],
    exchangeRequests: () => [...exchanges],
    apiStatuses: () => [...statuses],
    close: () => context.close(),
  };
}

function writeFakeTailscaleBin(rootDir: string, dnsName: string): string {
  const binDir = join(rootDir, "fake-ts-bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, "tailscale");
  const payload = JSON.stringify({
    BackendState: "Running",
    MagicDNSSuffix: "tailnet.example",
    CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: [dnsName.replace(/\.$/u, "")],
    Self: { DNSName: dnsName },
  });
  writeFileSync(binPath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${payload}\n`)});\n`, {
    encoding: "utf8", mode: 0o755,
  });
  chmodSync(binPath, 0o755);
  return binPath;
}

const DeviceNameRowSchema = z.object({ name: z.string() });

function queryPairedDeviceNames(dbFile: string): readonly string[] {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM devices ORDER BY paired_at ASC")
      .all()
      .map((row) => DeviceNameRowSchema.parse(row).name);
  } finally {
    db.close();
  }
}

function markAllPairedDevicesRevoked(dbFile: string, revokedAtIso: string): void {
  const db = new DatabaseSync(dbFile);
  try {
    db.prepare("UPDATE devices SET revoked_at = ? WHERE revoked_at IS NULL").run(revokedAtIso);
    db.prepare("UPDATE credentials SET revoked_at = ? WHERE origin = 'board_device' AND revoked_at IS NULL").run(revokedAtIso);
  } finally {
    db.close();
  }
}

export interface PairingBoardEnv {
  readonly server: RunningServer;
  readonly browser: Browser;
  readonly origin: string;
  readonly advanceClock: (ms: number) => void;
  readonly mintPairing: (options?: { readonly advance?: boolean }) => Promise<CreatePairingOutput>;
  readonly mintCode: () => Promise<string>;
  readonly exchangeCodeDirect: (code: string) => Promise<{ readonly status: number; readonly body: string }>;
  readonly listPairedDeviceNames: () => readonly string[];
  readonly revokeAllPairedDevices: () => void;
}

export interface WithPairingBoardOptions {
  readonly tailscaleDnsName?: string;
}

function createPairingBoardHelpers(
  server: RunningServer,
  browser: Browser,
  origin: string,
  clock: { readonly getMs: () => number; readonly advanceMs: (deltaMs: number) => void },
): PairingBoardEnv {
  return {
    server, browser, origin,
    advanceClock: (ms: number) => { clock.advanceMs(ms); },
    mintPairing(options?: { readonly advance?: boolean }): Promise<CreatePairingOutput> {
      if (options?.advance !== false) clock.advanceMs(RATE_LIMIT_GAP_MS);
      return createPairingOk(server);
    },
    mintCode(): Promise<string> {
      clock.advanceMs(RATE_LIMIT_GAP_MS);
      return mintBoardPairingCode(server);
    },
    async exchangeCodeDirect(code: string): Promise<{ readonly status: number; readonly body: string }> {
      const res = await exchangeNow(server, byCode(code));
      return { status: res.status, body: res.text };
    },
    listPairedDeviceNames: () => queryPairedDeviceNames(server.config.paths.dbFile),
    revokeAllPairedDevices: () => { markAllPairedDevicesRevoked(server.config.paths.dbFile, new Date(clock.getMs()).toISOString()); },
  };
}

export async function withPairingBoard(
  run: (env: PairingBoardEnv) => Promise<void>,
  options: WithPairingBoardOptions = {},
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-pairing-page-577-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  let baseMs = CLOCK_START_MS;
  try {
    const fixture = createSeg3E2eFixture(rootDir);
    const distDir = join(rootDir, "board-dist");
    await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const tsBin = options.tailscaleDnsName !== undefined ? writeFakeTailscaleBin(rootDir, options.tailscaleDnsName) : undefined;
    server = await bootWithBoardClock(
      (now) =>
        startServer({
          boardDistDir: distDir, sessionLocator: fixture.sessionLocator, now,
          configOptions: {
            env: {
              PATH: process.env["PATH"], ORCA_HOME: fixture.orcaHome, ORCA_PORT: "0",
              ORCA_HC_BIN: fixture.fakeHcBin, HC_SESSION: "isolated-board-pairing-577",
              XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
              ...(tsBin !== undefined ? { ORCA_TAILSCALE_BIN: tsBin } : {}),
            },
          },
        }),
      () => new Date(baseMs),
    );
    const host = options.tailscaleDnsName?.replace(/\.$/u, "");
    const origin = host !== undefined ? `http://${host}:${String(server.port)}` : server.baseUrl;
    const extraArgs = host !== undefined
      ? [`--host-resolver-rules=MAP ${host} 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=${origin}`]
      : [];
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS, ...extraArgs] });
    await run(createPairingBoardHelpers(server, browser, origin, { getMs: () => baseMs, advanceMs: (d) => { baseMs += d; } }));
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

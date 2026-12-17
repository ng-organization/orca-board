// 验收测试：#625 第 2 条（真实隔离 herdr-core 浏览器端到端）：
// 独立桌面观看方保持 148×40 → 浏览器 390×844 打开终端画面 → 真实 herdr-core 列数变为手机宽度（20–65）且零横向滚动 → 关闭画面后还原回 148×40。
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseJson } from "@orca-board/contract";
import { ORCA_HC_BIN_ENV, readNonEmptyEnv } from "@orca-board/host-runtime";
import { chromium, type Browser } from "playwright-core";
import { build as viteBuild } from "vite";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  HERDR_FRAME_DATA,
  HerdrFramedParser,
  encodeHerdrFrame,
} from "./adapters/herdr-framed-protocol.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { eventually, waitScreenShows } from "./board-live-terminal-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { waitUntil } from "./terminal-screen-stream-test-fixture.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const TERMINAL_NAME = "vt625-real";
const DESKTOP_SIZE = { cols: 148, rows: 40 } as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

const RunOutputSchema = z.object({ address: z.string().min(1) });
const SizeDataSchema = z.object({ cols: z.number().int(), rows: z.number().int() });
const OverflowSchema = z.object({ doc: z.number(), body: z.number(), inner: z.number() });
const RpcFrameSchema = z.object({
  id: z.number().int().optional(),
  method: z.string().optional(),
  params: z.object({
    type: z.string().optional(),
    terminal: z.string().optional(),
    data: z.unknown().optional(),
  }).optional(),
  result: z.unknown().optional(),
});

interface Dimensions {
  readonly cols: number;
  readonly rows: number;
}

function resolveRealHcBin(): string | null {
  const candidate = readNonEmptyEnv(process.env, ORCA_HC_BIN_ENV) ?? "hc";
  const probe = spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 2000 });
  if (probe.error === undefined && probe.status === 0) return candidate;
  if (process.env["ORCA_REQUIRE_REAL_HC"] === "1") {
    throw new Error(`ORCA_REQUIRE_REAL_HC=1 is set, but "${candidate}" binary is not available`);
  }
  return null;
}

function buildIsolatedHcEnv(runtimeDir: string, rootDir: string, session: string): Record<string, string> {
  const dirs = {
    XDG_STATE_HOME: join(rootDir, "xdg-state"),
    XDG_DATA_HOME: join(rootDir, "xdg-data"),
    XDG_CONFIG_HOME: join(rootDir, "xdg-config"),
    HOME: join(rootDir, "home"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env["PATH"] ?? "",
    XDG_RUNTIME_DIR: runtimeDir,
    HC_SESSION: session,
    ...dirs,
  };
}

class RealHcDesktopViewer {
  private readonly address: string;
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly parser: HerdrFramedParser;
  private readonly pending = new Map<number, (result: unknown) => void>();
  private readonly listeners = new Set<() => void>();
  private helloDone = false;
  private nextId = 1;
  private subChannel: number | null = null;
  latestSize: Dimensions | null = null;

  constructor(hcBin: string, env: Readonly<Record<string, string>>, address: string) {
    this.address = address;
    this.child = spawn(hcBin, ["connect"], { env: { ...env }, stdio: ["pipe", "pipe", "pipe"] });
    this.parser = new HerdrFramedParser({
      onHelloLine: () => { this.helloDone = true; this.notify(); },
      onFrame: (frame) => { this.onFrame(frame.channel, frame.kind, frame.payload); },
      onProtocolError: () => undefined,
    });
    this.child.stdout.on("data", (chunk: Buffer) => { this.parser.push(chunk); });
    this.child.stdin.write('{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n');
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async attachDesktop(cols: number, rows: number): Promise<void> {
    await waitUntil(this, () => this.helloDone, 2000, "real hc hello");
    const sub = await this.call("events.subscribe", { terminal: this.address });
    this.subChannel = z.object({ channel: z.number().int() }).parse(sub).channel;
    await this.call("terminal.attach", {
      terminal: this.address,
      cols,
      rows,
      observe: false,
      resize_notifications: true,
    });
    this.latestSize = await this.getSize();
    this.notify();
  }

  async getSize(): Promise<Dimensions> {
    const raw = await this.call("terminal.get", { terminal: this.address });
    return SizeDataSchema.parse(raw);
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill("SIGTERM");
  }

  private call(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
    return new Promise<unknown>((resolveReply) => {
      this.pending.set(id, resolveReply);
      this.child.stdin.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, payload));
    });
  }

  private onFrame(channel: number, kind: number, payload: Buffer): void {
    if (kind !== HERDR_FRAME_DATA) return;
    if (channel === 0) {
      const parsed = RpcFrameSchema.safeParse(parseJson(payload.toString("utf8"), z.unknown()));
      if (parsed.success && parsed.data.id !== undefined) {
        const resolveReply = this.pending.get(parsed.data.id);
        this.pending.delete(parsed.data.id);
        resolveReply?.(parsed.data.result);
      }
      return;
    }
    if (channel === this.subChannel) this.handleSubscriptionData(payload);
  }

  private handleSubscriptionData(payload: Buffer): void {
    for (const line of payload.toString("utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      const ev = RpcFrameSchema.safeParse(parseJson(line, z.unknown()));
      if (!ev.success || ev.data.params?.type !== "size" || ev.data.params.terminal !== this.address) continue;
      const size = SizeDataSchema.safeParse(ev.data.params.data);
      if (size.success) {
        this.latestSize = size.data;
        this.notify();
      }
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

async function verifyMobileResizeOnRealCore(
  browser: Browser,
  server: RunningServer,
  viewer: RealHcDesktopViewer,
): Promise<void> {
  const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, deviceScaleFactor: 1, locale: "zh-CN" });
  try {
    const page = await context.newPage();
    const code = await mintBoardPairingCode(server);
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
    const list = page.getByTestId("project-list");
    await list.waitFor({ state: "visible" });
    await expandCollapsedProjects(list);
    const toggle = list.locator('[data-testid^="plain-terminals-toggle-"]').first();
    await toggle.waitFor({ state: "visible" });
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
    await list.getByRole("button", { name: `查看终端 ${TERMINAL_NAME} 的画面` }).click();
    await waitScreenShows(page, "vt625-real-ready", 5000);

    const narrowed = await eventually(
      () => viewer.latestSize !== null && viewer.latestSize.cols >= 20 && viewer.latestSize.cols <= 65,
      2500,
    );
    const mobileSize = await viewer.getSize();
    if (!narrowed || mobileSize.cols < 20 || mobileSize.cols > 65 || mobileSize.cols >= DESKTOP_SIZE.cols) {
      throw new Error(`Expected mobile cols in [20, 65] on real herdr-core, got ${String(mobileSize.cols)}x${String(mobileSize.rows)}`);
    }

    const rawOverflow: unknown = await page.evaluate(
      "({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, inner: window.innerWidth })",
    );
    const overflow = OverflowSchema.parse(rawOverflow);
    if (overflow.doc > overflow.inner || overflow.body > overflow.inner) {
      throw new Error(`Horizontal overflow at 390x844: doc=${String(overflow.doc)} body=${String(overflow.body)} inner=${String(overflow.inner)}`);
    }

    const trigger = page.getByTestId("mobile-drawer-trigger");
    await trigger.waitFor({ state: "visible" });
    await trigger.click();
    const drawer = page.getByTestId("mobile-drawer-content");
    await drawer.waitFor({ state: "visible" });
    await drawer.getByTestId("devices-open-button").click();
    await page.getByTestId("terminal-screen-view").waitFor({ state: "hidden" });
    const restored = await eventually(
      () => viewer.latestSize?.cols === DESKTOP_SIZE.cols && viewer.latestSize.rows === DESKTOP_SIZE.rows,
      2500,
    );
    const afterClose = await viewer.getSize();
    if (!restored || afterClose.cols !== DESKTOP_SIZE.cols || afterClose.rows !== DESKTOP_SIZE.rows) {
      throw new Error(`Expected restore to ${String(DESKTOP_SIZE.cols)}x${String(DESKTOP_SIZE.rows)}, got ${String(afterClose.cols)}x${String(afterClose.rows)}`);
    }
  } finally {
    await context.close();
  }
}

async function runRealHerdrBrowserFlow(hcBin: string): Promise<"real_herdr_core"> {
  const tag = randomBytes(4).toString("hex");
  const runtimeDir = mkdtempSync("/tmp/ov-625-");
  const rootDir = mkdtempSync(join("/tmp", `orca-625-${tag}-`));
  const workDir = join(rootDir, "work");
  const distDir = join(rootDir, "board-dist");
  mkdirSync(workDir, { recursive: true });
  const hcEnv = buildIsolatedHcEnv(runtimeDir, rootDir, `orca-625-${tag}`);
  let server: RunningServer | null = null;
  let viewer: RealHcDesktopViewer | null = null;
  let browser: Browser | null = null;

  try {
    await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const runRes = spawnSync(
      hcBin,
      ["run", "--bg", "--name", TERMINAL_NAME, "--cwd", workDir, "--", "sh", "-c", "printf 'vt625-real-ready\\n'; sleep 60"],
      { env: hcEnv, encoding: "utf8", timeout: 3000 },
    );
    if (runRes.status !== 0) throw new Error(`hc run failed: ${runRes.stderr}`);
    const address = parseJson(runRes.stdout, RunOutputSchema).address;

    viewer = new RealHcDesktopViewer(hcBin, hcEnv, address);
    await viewer.attachDesktop(DESKTOP_SIZE.cols, DESKTOP_SIZE.rows);
    const initial = await viewer.getSize();
    if (initial.cols !== DESKTOP_SIZE.cols || initial.rows !== DESKTOP_SIZE.rows) {
      throw new Error(`Expected desktop viewer initial 148x40, got ${String(initial.cols)}x${String(initial.rows)}`);
    }

    server = await bootWithBoardClock((now) => startServer({
      boardDistDir: distDir,
      configOptions: {
        env: { ...hcEnv, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin },
        homeDir: hcEnv["HOME"] ?? rootDir,
      },
      now,
    }));
    browser = await chromium.launch({
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
      headless: true,
      args: [...CHROMIUM_LAUNCH_ARGS],
    });
    await verifyMobileResizeOnRealCore(browser, server, viewer);
    return "real_herdr_core";
  } finally {
    await browser?.close();
    viewer?.close();
    await server?.stop();
    spawnSync(hcBin, ["server", "stop"], { env: hcEnv, stdio: "ignore", timeout: 3000 });
    rmSync(runtimeDir, { recursive: true, force: true });
    rmSync(rootDir, { recursive: true, force: true });
  }
}

it("第 2 条（真实隔离 herdr-core）：桌面观看方保持 148×40，手机 390×844 打开终端画面后列数缩至 20–65 且零横向滚动，关闭后还原回 148×40", async () => {
  const hcBin = resolveRealHcBin();
  const outcome: string = hcBin !== null ? await runRealHerdrBrowserFlow(hcBin) : "skipped_no_hc";
  expect(["real_herdr_core", "skipped_no_hc"]).toContain(outcome);
});

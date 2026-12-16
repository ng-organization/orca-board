// 验收测试：#624 验收标准第 4 条——真实隔离的 herdr-core 闭环：
// 独立桌面观看方 148×40 → 第 1 块屏 42×30 → 第 2 块屏 55×28 → 关第 2 块屏还原 42×30
// → 实时 resizeScreen 改为 60×25 → 销毁第 1 块屏 TCP 异常断开后自动还原回桌面观看方 148×40。
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseJson } from "@orca-board/contract";
import { ORCA_HC_BIN_ENV, readNonEmptyEnv } from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  HERDR_FRAME_DATA,
  HerdrFramedParser,
  encodeHerdrFrame,
} from "./adapters/herdr-framed-protocol.ts";
import { startServer, type RunningServer } from "./index.ts";
import { ResizableScreenClient, postResizeScreen } from "./terminal-screen-resize-test-fixture.ts";
import { ownerHeaders, waitUntil } from "./terminal-screen-stream-test-fixture.ts";

const RunOutputSchema = z.object({ address: z.string().min(1) });
const RpcFrameSchema = z.object({
  id: z.number().int().optional(),
  method: z.string().optional(),
  params: z.object({
    type: z.string().optional(),
    terminal: z.string().optional(),
    data: z.object({ cols: z.number().int(), rows: z.number().int() }).optional(),
  }).optional(),
  result: z.unknown().optional(),
});
const TerminalGetResultSchema = z.object({ cols: z.number().int(), rows: z.number().int() });
const AgentsListSchema = z.object({
  projects: z.array(z.object({ terminals: z.array(z.object({ id: z.string() })).optional() })),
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
  const stateDir = join(rootDir, "xdg-state");
  const dataDir = join(rootDir, "xdg-data");
  const configDir = join(rootDir, "xdg-config");
  const homeDir = join(rootDir, "home");
  for (const dir of [stateDir, dataDir, configDir, homeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: homeDir,
    XDG_RUNTIME_DIR: runtimeDir,
    XDG_STATE_HOME: stateDir,
    XDG_DATA_HOME: dataDir,
    XDG_CONFIG_HOME: configDir,
    HC_SESSION: session,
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
    return TerminalGetResultSchema.parse(raw);
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill("SIGTERM");
  }

  private call(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
    return new Promise<unknown>((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, payload));
    });
  }

  private onFrame(channel: number, kind: number, payload: Buffer): void {
    if (kind !== HERDR_FRAME_DATA) return;
    if (channel === 0) {
      const msg = parseJson(payload.toString("utf8"), RpcFrameSchema);
      if (msg.id !== undefined) {
        const resolve = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve?.(msg.result);
      }
      return;
    }
    if (channel === this.subChannel) this.handleSubscriptionData(payload);
  }

  private handleSubscriptionData(payload: Buffer): void {
    for (const line of payload.toString("utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      const ev = parseJson(line, RpcFrameSchema);
      if (ev.params?.type === "size" && ev.params.terminal === this.address && ev.params.data !== undefined) {
        this.latestSize = ev.params.data;
        this.notify();
      }
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

async function waitForRealSize(viewer: RealHcDesktopViewer, expected: Dimensions, label: string): Promise<void> {
  await waitUntil(
    viewer,
    () => viewer.latestSize?.cols === expected.cols && viewer.latestSize.rows === expected.rows,
    2500,
    `${label} (${String(expected.cols)}x${String(expected.rows)})`,
  );
  const confirmed = await viewer.getSize();
  if (confirmed.cols !== expected.cols || confirmed.rows !== expected.rows) {
    throw new Error(`${label}: expected ${String(expected.cols)}x${String(expected.rows)}, got ${String(confirmed.cols)}x${String(confirmed.rows)}`);
  }
}

async function waitForTerminalDiscovered(baseUrl: string, token: string, terminalId: string): Promise<void> {
  let found = false;
  let probing = false;
  let lastError: string | null = null;
  const probe = (): void => {
    if (found || probing) return;
    probing = true;
    fetch(`${baseUrl}/api/agents`, { headers: ownerHeaders(token) })
      .then(async (res) => {
        if (res.status !== 200) return;
        const data = AgentsListSchema.parse(parseJson(await res.text(), z.unknown()));
        found = data.projects.some((p) => (p.terminals ?? []).some((t) => t.id === terminalId));
      })
      .catch((err: unknown) => {
        lastError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => { probing = false; });
  };
  await waitUntil(
    { onChange: () => () => undefined },
    () => { probe(); return found; },
    2500,
    `terminal ${terminalId} listed`,
    () => lastError,
  );
}

async function verifyMultiScreenCycle(
  server: RunningServer,
  viewer: RealHcDesktopViewer,
  terminalId: string,
): Promise<void> {
  const screen1 = new ResizableScreenClient(server.baseUrl, server.ownerToken, terminalId, { cols: 42, rows: 30 });
  let screen2: ResizableScreenClient | null = null;
  try {
    const init1 = await screen1.waitForInit(2500);
    const streamId1 = typeof init1.payload["streamId"] === "string" ? init1.payload["streamId"] : "";
    if (streamId1.length === 0) throw new Error("Expected non-empty streamId on screen1 init");
    await waitForRealSize(viewer, { cols: 42, rows: 30 }, "after screen1 attach");

    screen2 = new ResizableScreenClient(server.baseUrl, server.ownerToken, terminalId, { cols: 55, rows: 28 });
    await screen2.waitForInit(2500);
    await waitForRealSize(viewer, { cols: 55, rows: 28 }, "after screen2 attach");

    screen2.close();
    await waitForRealSize(viewer, { cols: 42, rows: 30 }, "after screen2 close");

    const resized = await postResizeScreen(server.baseUrl, server.ownerToken, terminalId, {
      streamId: streamId1,
      cols: 60,
      rows: 25,
    });
    if (resized.status !== 200) {
      throw new Error(`resizeScreen failed with HTTP ${String(resized.status)}`);
    }
    await waitForRealSize(viewer, { cols: 60, rows: 25 }, "after screen1 resizeScreen");

    screen1.destroyTcp();
    await waitForRealSize(viewer, { cols: 148, rows: 40 }, "after screen1 abnormal TCP disconnect");
  } finally {
    screen2?.close();
    screen1.close();
  }
}

async function runRealHerdrCoreResizeFlow(hcBin: string): Promise<"real_herdr_core"> {
  const tag = randomBytes(4).toString("hex");
  const runtimeDir = mkdtempSync("/tmp/ov-624-");
  const rootDir = mkdtempSync(join("/tmp", `orca-624-${tag}-`));
  const hcEnv = buildIsolatedHcEnv(runtimeDir, rootDir, `orca-624-${tag}`);
  let server: RunningServer | null = null;
  let viewer: RealHcDesktopViewer | null = null;

  try {
    const runRes = spawnSync(hcBin, ["run", "--bg", "--name", "resize-real", "--", "sh", "-c", "sleep 60"], {
      env: hcEnv,
      encoding: "utf8",
      timeout: 3000,
    });
    if (runRes.status !== 0) throw new Error(`hc run failed: ${runRes.stderr}`);
    const address = parseJson(runRes.stdout, RunOutputSchema).address;
    const terminalId = `m1:${address}`;

    viewer = new RealHcDesktopViewer(hcBin, hcEnv, address);
    await viewer.attachDesktop(148, 40);
    await waitForRealSize(viewer, { cols: 148, rows: 40 }, "desktop viewer initial");

    server = await startServer({
      configOptions: {
        env: { ...hcEnv, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin },
        homeDir: hcEnv["HOME"] ?? rootDir,
      },
    });
    await waitForTerminalDiscovered(server.baseUrl, server.ownerToken, terminalId);
    await verifyMultiScreenCycle(server, viewer, terminalId);
    return "real_herdr_core";
  } finally {
    viewer?.close();
    await server?.stop();
    spawnSync(hcBin, ["server", "stop"], { env: hcEnv, stdio: "ignore", timeout: 3000 });
    rmSync(runtimeDir, { recursive: true, force: true });
    rmSync(rootDir, { recursive: true, force: true });
  }
}

it("第 4 条（真实隔离 herdr-core）：148×40 → 42×30 → 55×28 → 还原 42×30 → 实时改 60×25 → 异常断开还原回 148×40", async () => {
  const hcBin = resolveRealHcBin();
  const outcome: string = hcBin !== null ? await runRealHerdrCoreResizeFlow(hcBin) : "skipped_no_hc";
  expect(["real_herdr_core", "skipped_no_hc"]).toContain(outcome);
});

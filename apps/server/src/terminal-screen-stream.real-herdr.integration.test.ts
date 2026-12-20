// 验收测试：#624 验收标准第 4 条——真实隔离的 herdr-core 闭环：
// 独立桌面观看方 148×40 → 第 1 块屏 42×30 → 第 2 块屏 55×28 → 关第 2 块屏还原 42×30
// → 实时 resizeScreen 改为 60×25 → 销毁第 1 块屏 TCP 异常断开后自动还原回桌面观看方 148×40。
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { startServer, type RunningServer } from "./index.ts";
import {
  RealHcDesktopViewer,
  buildIsolatedHcEnv,
  resolveRealHcBin,
  type Dimensions,
} from "./real-herdr-desktop-viewer-test-fixture.ts";
import { ResizableScreenClient, postResizeScreen } from "./terminal-screen-resize-test-fixture.ts";
import { ownerHeaders, waitUntil } from "./terminal-screen-stream-test-fixture.ts";

const RunOutputSchema = z.object({ address: z.string().min(1) });
const AgentsListSchema = z.object({
  projects: z.array(z.object({ terminals: z.array(z.object({ id: z.string() })).optional() })),
});

async function waitForRealSize(viewer: RealHcDesktopViewer, expected: Dimensions, label: string): Promise<void> {
  await viewer.waitForSize(expected, 2500, label);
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
    viewer.assertHealthy();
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

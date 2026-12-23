// #826 验收预写：源码开发态（仓库里没有 release-metadata.json）下走 startServer 的 GET /health。
// AC3：挂了临时看板构建（ORCA_BOARD_DIST_DIR）时 buildId 确定且非空；换掉 index.html 的入口脚本（文件名和内容）后 buildId 必然变；
//      既无元数据又无看板静态资源时 buildId / releaseVersion / releaseSeq 三字段返回 null。
// AC4：无论 ORCA_HOME、看板目录或 Tailscale 名字是什么，/health 响应 JSON 里都没有文件路径、目录名、主机名或 ts.net 域名。
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort } from "./adapters/herdr-types.ts";
import { startServer } from "./index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROBE_TS_LABEL = "probe826-host";
const PROBE_TS_NAME = [PROBE_TS_LABEL, "tail826c", "ts", "net"].join(".");

const HealthSchema = z.looseObject({ ok: z.boolean(), tailscaleHost: z.unknown().optional() });

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class EmptyHerdrClient implements HerdrClientPort {
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] });
  }
  listMachines() {
    return Promise.resolve([]);
  }
  execOnMachine() {
    return Promise.resolve(fakeHcExecResult());
  }
  isConnected(): boolean {
    return true;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "orca-826-health-"));
  tempDirs.push(root);
  return root;
}

/** 照 Vite 产物的样子写一份看板构建：index.html 引一个入口脚本 assets/<entryName>。 */
function writeBoardDist(distDir: string, entryName: string, entryBody: string): string {
  mkdirSync(join(distDir, "assets"), { recursive: true });
  writeFileSync(
    join(distDir, "index.html"),
    `<!doctype html><html><head><script type="module" crossorigin src="/assets/${entryName}"></script></head><body><div id="root"></div></body></html>\n`,
    "utf8",
  );
  writeFileSync(join(distDir, "assets", entryName), entryBody, "utf8");
  return distDir;
}

function writeFakeTailscale(root: string): string {
  const bin = join(root, "fake-tailscale");
  const status = {
    BackendState: "Running",
    MagicDNSSuffix: PROBE_TS_NAME.split(".").slice(1).join("."),
    CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: [PROBE_TS_NAME],
    Self: { DNSName: `${PROBE_TS_NAME}.` },
  };
  writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(status))} + "\\n");\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

function isolatedEnv(root: string, distDir: string, extra?: Record<string, string>): Record<string, string> {
  return {
    ORCA_HOME: join(root, "orca-home-probe826"),
    ORCA_PORT: "0",
    ORCA_BOARD_DIST_DIR: distDir,
    HC_SESSION: `orca-826-health-${String(process.pid)}`,
    ...(extra ?? {}),
  };
}

/** `untilHostKnown`：刚开门时主机名还没查到，等查完再取。 */
async function fetchHealth(env: Record<string, string>, untilHostKnown = false): Promise<{ readonly text: string; readonly body: z.infer<typeof HealthSchema> }> {
  const server = await startServer({ configOptions: { env }, herdrClient: new EmptyHerdrClient() });
  try {
    return await vi.waitFor(async () => {
      const res = await fetch(`${server.baseUrl}/health`);
      expect(res.status).toBe(200);
      const text = await res.text();
      const body = parseJson(text, HealthSchema);
      if (untilHostKnown) expect(body.tailscaleHost).not.toEqual({ status: "pending" });
      return { text, body };
    }, { timeout: 3_000, interval: 25 });
  } finally {
    await server.stop();
  }
}

async function buildIdForDist(root: string, distName: string, entryName: string, entryBody: string): Promise<unknown> {
  const distDir = writeBoardDist(join(root, distName), entryName, entryBody);
  const { body } = await fetchHealth(isolatedEnv(root, distDir));
  return body["buildId"];
}

it("AC3: with no release-metadata.json but a mounted board dist, /health returns a deterministic non-empty buildId", async () => {
  const root = makeRoot();
  const first = await buildIdForDist(root, "dist-a", "index-Aa826one.js", "console.log('board build one');\n");
  expect(typeof first).toBe("string");
  expect(String(first).length).toBeGreaterThan(0);
  // 同一份构建内容放到另一个目录、重新起后台：buildId 不变（确定性，且与所在目录无关）。
  const again = await buildIdForDist(root, "dist-b-other-place", "index-Aa826one.js", "console.log('board build one');\n");
  expect(again).toBe(first);
});

it("AC3: replacing the index.html entry script (file name and content) always changes buildId", async () => {
  const root = makeRoot();
  const before = await buildIdForDist(root, "dist-v1", "index-Aa826one.js", "console.log('board build one');\n");
  const after = await buildIdForDist(root, "dist-v2", "index-Bb826two.js", "console.log('board build two');\n");
  expect(typeof before).toBe("string");
  expect(typeof after).toBe("string");
  expect(after).not.toBe(before);
});

it("AC3: with neither release metadata nor board static assets, buildId / releaseVersion / releaseSeq are all null", async () => {
  const root = makeRoot();
  const { body } = await fetchHealth(isolatedEnv(root, join(root, "no-board-dist-here")));
  expect(body.ok).toBe(true);
  expect({ buildId: body["buildId"], releaseVersion: body["releaseVersion"], releaseSeq: body["releaseSeq"] }).toEqual({
    buildId: null,
    releaseVersion: null,
    releaseSeq: null,
  });
});

it("AC4: whatever ORCA_HOME, board dist directory or Tailscale name, /health JSON has no path, directory name, host name or ts.net domain", async () => {
  const root = makeRoot();
  const distDir = writeBoardDist(join(root, "board-dist-probe826"), "index-Cc826probe.js", "console.log('probe');\n");
  const env = isolatedEnv(root, distDir, { ORCA_TAILSCALE_BIN: writeFakeTailscale(root) });
  const { text, body } = await fetchHealth(env, true);
  expect(body.tailscaleHost, "前提：后台已经拿到这台机器的 Tailscale 名字").toEqual({ status: "ready" });
  expect(Object.keys(body)).toEqual(expect.arrayContaining(["buildId", "releaseVersion", "releaseSeq"]));
  const lowered = text.toLowerCase();
  const forbidden = [
    root, basename(root), distDir, "board-dist-probe826", env["ORCA_HOME"] ?? "", "orca-home-probe826", "assets/",
    REPO_ROOT, tmpdir(), homedir(), process.cwd(), hostname(), ".ts.net", PROBE_TS_LABEL,
  ];
  for (const needle of forbidden) {
    expect(lowered, `/health must not contain ${JSON.stringify(needle)}`).not.toContain(needle.toLowerCase());
  }
  expect(JSON.stringify(body["buildId"] ?? null)).not.toMatch(/[/\\]/u);
});

// #826 验收预写：发版目录里的 GET /health。
// 照发版包的布局在临时目录搭一个版本目录：<版本>/release-metadata.json、<版本>/app/（后台源码与共用包）、
// <版本>/app/apps/board/dist/（临时看板构建），再像 `orca serve` 那样用 node 直接起 <版本>/app/apps/server/src/index.ts。
// AC2：元数据含 version / releaseSeq / buildId 时，/health 回对应的 releaseVersion / releaseSeq / buildId，且保留全部既有字段；
// AC3：元数据未写 buildId 时，从实际加载的 apps/board/dist/index.html 推算出非空 buildId，换掉入口脚本后必然变化；
// AC4：响应 JSON 里没有版本目录、app 目录等任何路径或目录名，也没有主机名或 ts.net 域名。
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { CONTRACT_VERSION, RELEASE_METADATA_FILENAME, parseJson, resolveReleaseTarget } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startFakeHerdrServer } from "./testing/fake-herdr-server.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROBE_TS_LABEL = "probe826-release";
const PROBE_TS_NAME = [PROBE_TS_LABEL, "tail826d", "ts", "net"].join(".");
const SKIPPED_DIR_NAMES = new Set(["dist", "coverage", "testing", ".cache"]);
const TEST_FILE_RE = /(?:\.test\.[^/]+|-test-fixture\.[^/]+|\.(?:integration|e2e)-helper\.[^/]+)$/u;

const HealthSchema = z.looseObject({
  ok: z.boolean(),
  shuttingDown: z.boolean(),
  contractVersion: z.string(),
  pid: z.number(),
  startedAt: z.string(),
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

interface ReleaseLayout {
  readonly root: string;
  readonly versionDir: string;
  readonly appDir: string;
  readonly env: Record<string, string>;
}

function copyWorkspaceDir(relDir: string, appDir: string): void {
  const srcRoot = join(REPO_ROOT, relDir);
  cpSync(srcRoot, join(appDir, relDir), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const rel = relative(srcRoot, src);
      return !rel.split("/").some((seg) => SKIPPED_DIR_NAMES.has(seg)) && !TEST_FILE_RE.test(rel);
    },
  });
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

async function stageReleaseLayout(): Promise<ReleaseLayout> {
  const root = mkdtempSync(join(tmpdir(), "orca-826-release-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const fakeHerdr = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: [],
  });
  cleanups.push(() => fakeHerdr.close());
  const versionDir = join(root, "versions", "0.4.0-probe826");
  const appDir = join(versionDir, "app");
  mkdirSync(join(appDir, "apps", "board"), { recursive: true });
  for (const file of ["package.json", "pnpm-workspace.yaml"]) copyFileSync(join(REPO_ROOT, file), join(appDir, file));
  copyFileSync(join(REPO_ROOT, "apps/board/package.json"), join(appDir, "apps/board/package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(appDir, "node_modules"), "dir");
  copyWorkspaceDir("apps/server", appDir);
  copyWorkspaceDir("packages", appDir);
  for (const dir of ["home", "elsewhere", "xdg/config", "xdg/data", "xdg/state", "xdg/run"]) mkdirSync(join(root, dir), { recursive: true });
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg/config"),
    XDG_DATA_HOME: join(root, "xdg/data"),
    XDG_STATE_HOME: join(root, "xdg/state"),
    XDG_RUNTIME_DIR: join(root, "xdg/run"),
    ORCA_LANG: "en",
    ORCA_HOME: join(root, "orca-home-probe826"),
    ORCA_PORT: "0",
    ORCA_HC_BIN: fakeHerdr.hcBin,
    ORCA_TAILSCALE_BIN: writeFakeTailscale(root),
    HC_SESSION: `orca-826-release-${String(process.pid)}`,
  };
  return { root, versionDir, appDir, env };
}

function writeBoardDist(layout: ReleaseLayout, entryName: string, entryBody: string): void {
  const distDir = join(layout.appDir, "apps", "board", "dist");
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(join(distDir, "assets"), { recursive: true });
  writeFileSync(
    join(distDir, "index.html"),
    `<!doctype html><html><head><script type="module" crossorigin src="/assets/${entryName}"></script></head><body><div id="root"></div></body></html>\n`,
    "utf8",
  );
  writeFileSync(join(distDir, "assets", entryName), entryBody, "utf8");
}

function writeReleaseMetadata(layout: ReleaseLayout, extra: Record<string, unknown>): void {
  const metadata = {
    schemaVersion: 1,
    version: "0.4.0",
    releaseSeq: 7,
    tag: "v0.4.0",
    commitSha: "c".repeat(40),
    target: resolveReleaseTarget(process.platform, process.arch) ?? "linux-x64",
    nodeVersion: process.versions.node,
    builtAt: "2026-12-18T08:00:00.000Z",
    ...extra,
  };
  writeFileSync(join(layout.versionDir, RELEASE_METADATA_FILENAME), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

async function fetchReleaseHealth(layout: ReleaseLayout): Promise<{ readonly text: string; readonly body: z.infer<typeof HealthSchema>; readonly childPid: number | undefined }> {
  const child = spawn(process.execPath, [join(layout.appDir, "apps", "server", "src", "index.ts")], {
    cwd: join(layout.root, "elsewhere"),
    env: layout.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((done) => { child.once("exit", () => { done(); }); });
  try {
    let output = "";
    const baseUrl = await new Promise<string | null>((done) => {
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\//u.exec(output);
        if (match?.[1] !== undefined) done(match[1]);
      });
      child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      child.once("exit", () => { done(null); });
    });
    expect(baseUrl, output).not.toBeNull();
    const res = await fetch(`${baseUrl ?? "http://127.0.0.1:1"}/health`);
    expect(res.status, output).toBe(200);
    const text = await res.text();
    return { text, body: parseJson(text, HealthSchema), childPid: child.pid };
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}

it("AC2/AC4: in a release layout, /health returns release-metadata.json's releaseVersion / releaseSeq / buildId, keeps every existing field, and leaks no path, directory name, host name or ts.net domain", async () => {
  const layout = await stageReleaseLayout();
  writeReleaseMetadata(layout, { buildId: "0.4.0-7-rel826" });
  writeBoardDist(layout, "index-Rr826one.js", "console.log('release board one');\n");
  const { text, body, childPid } = await fetchReleaseHealth(layout);
  expect({ buildId: body["buildId"], releaseVersion: body["releaseVersion"], releaseSeq: body["releaseSeq"] }).toEqual({
    buildId: "0.4.0-7-rel826",
    releaseVersion: "0.4.0",
    releaseSeq: 7,
  });
  expect(body).toMatchObject({ ok: true, shuttingDown: false, contractVersion: CONTRACT_VERSION, pid: childPid });
  expect(Number.isNaN(Date.parse(body.startedAt))).toBe(false);
  const lowered = text.toLowerCase();
  const forbidden = [
    layout.root, basename(layout.root), layout.versionDir, "0.4.0-probe826", layout.appDir, "app/apps", "apps/board",
    "versions/", layout.env["ORCA_HOME"] ?? "", "orca-home-probe826", REPO_ROOT, tmpdir(), hostname(), ".ts.net", PROBE_TS_LABEL,
  ];
  for (const needle of forbidden) {
    expect(lowered, `/health must not contain ${JSON.stringify(needle)}`).not.toContain(needle.toLowerCase());
  }
});

it("AC3: in a release layout whose release-metadata.json has no buildId, /health keeps its releaseVersion / releaseSeq and derives a non-empty buildId from the loaded board dist that changes with the entry script", async () => {
  const layout = await stageReleaseLayout();
  writeReleaseMetadata(layout, {});
  writeBoardDist(layout, "index-Rr826one.js", "console.log('release board one');\n");
  const first = await fetchReleaseHealth(layout);
  writeBoardDist(layout, "index-Rr826two.js", "console.log('release board two');\n");
  const second = await fetchReleaseHealth(layout);
  for (const run of [first, second]) {
    expect({ releaseVersion: run.body["releaseVersion"], releaseSeq: run.body["releaseSeq"] }).toEqual({ releaseVersion: "0.4.0", releaseSeq: 7 });
    expect(typeof run.body["buildId"]).toBe("string");
    expect(String(run.body["buildId"]).length).toBeGreaterThan(0);
    expect(String(run.body["buildId"])).not.toMatch(/[/\\]/u);
  }
  expect(second.body["buildId"]).not.toBe(first.body["buildId"]);
});

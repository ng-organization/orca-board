// #575 验收预写，第 6 条：`orca open` 对真后台跑通。
// 只看外面看得到的：真起后台（startServer，临时 ORCA_HOME、端口 0、进程内假 herdr-core，看板现场构建后由后台托管），
// 真起命令行子进程 `orca open`（临时 HOME、ORCA_HOME，凭证文件放后台发的交办人凭证，ORCA_URL 指向这个后台；
// PATH 最前面放假的 `open` / `xdg-open`，只把收到的地址记进文件，不开真浏览器），
// 再用真浏览器打开它交出的地址：看板得用地址里的 `#code=` 经 `pairing.exchange`（POST /api/pairing/exchange）换到凭证、进得了看板，
// 全程不碰旧的 /api/auth/* 接口。
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import react from "@vitejs/plugin-react";
import { chromium, type Browser } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const CLI_BIN = resolve(import.meta.dirname, "../../cli/src/bin.ts");

const OpenOutputSchema = z.looseObject({ url: z.string(), ttlSeconds: z.number() });

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startBoardServer(root: string): Promise<RunningServer> {
  const distDir = join(root, "board-dist");
  await viteBuild({ root: BOARD_DIR, plugins: [react()], logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  const orcaHome = join(root, "server-home");
  mkdirSync(orcaHome, { recursive: true, mode: 0o700 });
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0" }, homeDir: orcaHome },
    herdrClient: createStubHerdrClient(),
    boardDistDir: distDir,
  });
  cleanups.push(() => server.stop());
  return server;
}

/** 假的浏览器打开命令：把收到的地址追加进 `log`。 */
function writeFakeOpeners(root: string, log: string): string {
  const binDir = join(root, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  for (const name of ["open", "xdg-open"]) {
    const file = join(binDir, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\n`, { encoding: "utf8", mode: 0o755 });
    chmodSync(file, 0o755);
  }
  return binDir;
}

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runOrcaOpen(root: string, server: RunningServer, fakeBin: string): Promise<RunResult> {
  const cliHome = join(root, "cli-home");
  mkdirSync(join(cliHome, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(cliHome, "config", "owner-credential.json"), `${JSON.stringify({ token: server.ownerToken })}\n`, { mode: 0o600 });
  return new Promise<RunResult>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_BIN, "open"], {
      cwd: root,
      env: { PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`, HOME: cliHome, ORCA_HOME: cliHome, ORCA_URL: server.baseUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

it("第 6 条：`orca open` 对真后台交出带 #code= 的地址，看板用它经 pairing.exchange 换到凭证、进得了看板，不碰旧 /api/auth/*", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-open-575-"));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const server = await startBoardServer(root);
  const openedLog = join(root, "opened.txt");

  const run = await runOrcaOpen(root, server, writeFakeOpeners(root, openedLog));
  expect(run.exitCode, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0);
  const output = parseJson(run.stdout, OpenOutputSchema);
  expect(output.url.startsWith(`${server.baseUrl}/#code=`)).toBe(true);
  expect(output.ttlSeconds).toBe(180);
  await vi.waitFor(() => {
    expect(existsSync(openedLog) ? readFileSync(openedLog, "utf8").trim() : "").toBe(output.url);
  }, { timeout: 2_000, interval: 25 });

  const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
  const browser: Browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
  cleanups.push(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en" });
  const apiCalls: Array<{ readonly path: string; readonly status: number }> = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/")) apiCalls.push({ path: pathname, status: response.status() });
  });

  await page.goto(output.url);
  await page.locator('[data-testid="project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });

  expect(apiCalls).toContainEqual({ path: "/api/pairing/exchange", status: 200 });
  expect(apiCalls.filter((call) => call.path.startsWith("/api/auth/"))).toEqual([]);
});

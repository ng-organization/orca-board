// #188 验收预写：真进程。真 `orca` 命令起后台；数据全部放临时目录，herdr-core 用替身和单独会话名。
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../bin.ts");
const ISO_B_PORT = 25743;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orca-acceptance-serve-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

function isolatedBaseEnv(root: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_DATA_HOME: join(root, "xdg", "data"),
    XDG_STATE_HOME: join(root, "xdg", "state"),
    XDG_RUNTIME_DIR: join(root, "xdg", "run"),
    HC_SESSION: `orca-acceptance-188-${String(process.pid)}`,
    ORCA_LANG: "en",
  };
}

async function writeExecutable(path: string, text: string): Promise<string> {
  await writeFile(path, text, { encoding: "utf8", mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

async function writeFakeHc(root: string): Promise<string> {
  return writeExecutable(join(root, "fake-hc"), [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'events.subscribe') reply(id, { seq: 1, terminals: [] });",
    "  else if (method === 'terminal.list') reply(id, { terminals: [], hidden_finished: 0, machines: [] });",
    "  else if (method === 'machine.list') reply(id, { machines: [] });",
    "  else reply(id, {});",
    "});",
    "",
  ].join("\n"));
}

function runOrca(args: readonly string[], env: Readonly<Record<string, string>>): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(process.execPath, [BIN_PATH, ...args], { env: { ...env }, stdio: ["ignore", "pipe", "pipe"] });
}

function collectUntilExit(child: ChildProcessByStdio<null, Readable, Readable>): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
  child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
  return new Promise((done, fail) => {
    child.once("error", fail);
    child.once("exit", (code) => { done({ code, stdout, stderr }); });
  });
}

function waitForListening(child: ChildProcessByStdio<null, Readable, Readable>): Promise<{ readonly baseUrl: string | null; readonly output: string }> {
  let output = "";
  return new Promise((done) => {
    const onData = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\//u.exec(output);
      if (match?.[1] !== undefined) done({ baseUrl: match[1], output });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (c: Buffer) => { output += c.toString("utf8"); });
    child.once("exit", (code) => { done({ baseUrl: null, output: `${output}\n[orca exited with ${String(code)}]` }); });
  });
}

it("D6 listen: real `orca serve` with ORCA_PORT=0 starts the real backend on a random port", async () => {
  const root = await makeRoot();
  await mkdir(join(root, "home"), { recursive: true });
  const env = { ...isolatedBaseEnv(root), ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: await writeFakeHc(root) };
  const child = runOrca(["serve"], env);
  const exited = collectUntilExit(child);
  cleanups.push(async () => {
    child.kill("SIGTERM");
    await exited;
  });
  const listening = await waitForListening(child);
  expect(listening.output).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+\//u);
  const port = Number(new URL(listening.baseUrl ?? "http://127.0.0.1:1").port);
  expect(port).toBeGreaterThan(0);
  const health = await fetch(`${listening.baseUrl ?? ""}/health`);
  expect(health.status).toBe(200);
});

async function serveWithStub(root: string, args: readonly string[], extraEnv: Readonly<Record<string, string>>): Promise<unknown> {
  const stub = await writeExecutable(
    join(root, "stub-server.mjs"),
    "process.stdout.write(JSON.stringify({ home: process.env.ORCA_HOME ?? null, port: process.env.ORCA_PORT ?? null, apiPrefix: process.env.ORCA_API_PREFIX ?? null }) + '\\n');\n",
  );
  const run = await collectUntilExit(runOrca(["serve", ...args], { ...isolatedBaseEnv(root), ORCA_SERVER_ENTRY: stub, ...extraEnv }));
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  return parseJson(run.stdout, z.strictObject({ home: z.string().nullable(), port: z.string().nullable(), apiPrefix: z.string().nullable() }));
}

it('D3 + D8: real `orca serve` with ORCA_HOME=/iso/a and --orca-home "   " hands the backend ORCA_HOME=/iso/a and no ORCA_API_PREFIX', async () => {
  const root = await makeRoot();
  const seen = await serveWithStub(root, ["--orca-home", "   "], { ORCA_HOME: "/iso/a", ORCA_API_PREFIX: "/v2" });
  expect(seen).toMatchObject({ home: "/iso/a", apiPrefix: null });
});

it('D4: real `orca serve --orca-home " /iso/b "` hands the backend the trimmed root and the port the backend derives for it', async () => {
  const root = await makeRoot();
  const seen = await serveWithStub(root, ["--orca-home", " /iso/b "], {});
  expect(seen).toMatchObject({ home: "/iso/b" });
  expect([null, String(ISO_B_PORT)]).toContain(z.object({ port: z.string().nullable() }).parse(seen).port);
});

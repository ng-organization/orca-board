import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";

const execFileAsync = promisify(execFile);
const extraCleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (extraCleanups.length > 0) await extraCleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraCleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

it("#855 R3: thin CLI slots acquire/release prefixes remote ORCA_MACHINE when --holder is omitted", async () => {
  const dir = makeTempDir("orca-r3-cli-");
  const cliPath = join(dir, "orca");
  writeFileSync(cliPath, buildThinOrcaCliScript(), "utf8");
  chmodSync(cliPath, 0o755);
  const tokenFile = join(dir, "token.json");
  const received: { path: string; body: unknown }[] = [];
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body: unknown = parseJson(raw.length > 0 ? raw : "{}", z.unknown());
      received.push({ path: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => { srv.listen(0, "127.0.0.1", resolve); });
  extraCleanups.push(() => new Promise<void>((resolve) => { srv.close(() => { resolve(); }); }));
  const addr = srv.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  writeFileSync(tokenFile, JSON.stringify({ token: "tok-test", backendUrl: `http://127.0.0.1:${String(port)}` }), "utf8");

  const runCli = (args: readonly string[], env: Record<string, string>) =>
    execFileAsync(process.execPath, [cliPath, ...args], { env: { PATH: process.env["PATH"] ?? "", ORCA_TOKEN_FILE: tokenFile, ...env } });

  await runCli(["slots", "acquire", "--scope", "gpu:0"], { ORCA_MACHINE: "devbox", HC_TERMINAL_ID: "t42" });
  await runCli(["slots", "release", "--scope", "gpu:0"], { ORCA_MACHINE: "devbox", HC_TERMINAL_ID: "t42" });
  await runCli(["slots", "acquire", "--scope", "gpu:0"], { ORCA_MACHINE: "m1", HC_TERMINAL_ID: "t42" });
  await runCli(["slots", "acquire", "--scope", "gpu:0", "--holder", "other/t9"], { ORCA_MACHINE: "devbox", HC_TERMINAL_ID: "t42" });

  expect(received).toEqual([
    { path: "/slots/acquire", body: { scope: "gpu:0", holder: "devbox/t42" } },
    { path: "/slots/release", body: { scope: "gpu:0", holder: "devbox/t42" } },
    { path: "/slots/acquire", body: { scope: "gpu:0", holder: "t42" } },
    { path: "/slots/acquire", body: { scope: "gpu:0", holder: "other/t9" } },
  ]);
});

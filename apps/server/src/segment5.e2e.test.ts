import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  LaunchAgentOutputSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { API_PREFIX, startServer } from "./index.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

async function writeExecutableStub(filePath: string, body: string): Promise<void> {
  await writeFile(filePath, body, "utf8");
  await chmod(filePath, 0o755);
}

function waitForFileContent(filePath: string): Promise<string> {
  return vi.waitFor(async () => {
    const text = await readFile(filePath, "utf8");
    if (text.trim().length === 0) throw new Error("empty file");
    return text;
  }, { timeout: 8_000, interval: 50 });
}

async function startEventRelay(): Promise<number> {
  const subscribers = new Set<Socket>();
  const server = createServer((socket) => {
    subscribers.add(socket);
    socket.on("close", () => { subscribers.delete(socket); });
    createInterface({ input: socket }).on("line", (line) => {
      for (const peer of subscribers) if (peer !== socket) peer.write(`${line}\n`);
    });
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => { server.off("error", rej); res(); });
  });
  cleanups.push(() => new Promise<void>((res) => { for (const s of subscribers) s.destroy(); server.close(() => { res(); }); }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("relay did not bind");
  return addr.port;
}

async function writeFakeHcForLaunch(root: string, sessionDumpFile: string, relayPort: number): Promise<string> {
  const binPath = join(root, "fake-hc");
  const script = [
    "#!/usr/bin/env node",
    'import { spawn } from "node:child_process";',
    'import { renameSync, writeFileSync } from "node:fs";',
    'import { createConnection } from "node:net";',
    'import { createInterface } from "node:readline";',
    `const relayPort = ${String(relayPort)};`,
    "const writeFileAtomic = (target, text) => { const tmp = target + '.' + String(process.pid) + '.tmp'; writeFileSync(tmp, text, 'utf8'); renameSync(tmp, target); };",
    `writeFileAtomic(${JSON.stringify(sessionDumpFile)}, JSON.stringify({ session: process.env.HC_SESSION ?? "", ssh: process.env.SSH_AUTH_SOCK ?? null, dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null, gh: process.env.GITHUB_TOKEN ?? null }));`,
    "let seq = 2;",
    "const writeMsg = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    "const pushRelay = (obj, done) => { const s = createConnection({ host: '127.0.0.1', port: relayPort }, () => { s.end(JSON.stringify(obj) + '\\n', done); }); };",
    "let subscribed = false;",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim() || subscribed) return;",
    "  const { id, method, params } = JSON.parse(line);",
    "  if (method === 'events.subscribe') {",
    "    subscribed = true;",
    "    const sub = createConnection({ host: '127.0.0.1', port: relayPort });",
    "    createInterface({ input: sub }).on('line', (evLine) => {",
    "      if (!evLine.trim()) return;",
    "      const msg = JSON.parse(evLine);",
    "      if (msg.kind === 'spawn') {",
    "        const { term, env } = msg;",
    "        writeMsg({ jsonrpc: '2.0', method: 'event', params: { seq: seq++, type: 'created', terminal: term.address, data: term } });",
    "        const child = spawn(term.argv[0], term.argv.slice(1), { cwd: term.cwd || process.cwd(), env: { ...process.env, SSH_AUTH_SOCK: '/inherited/daemon.sock', ...env, HC_TERMINAL_ADDR: term.address }, stdio: 'ignore' });",
    "        child.once('exit', (code) => { writeMsg({ jsonrpc: '2.0', method: 'event', params: { seq: seq++, type: 'finished', terminal: term.address, data: { exit_code: code ?? 1, finished_ms: Date.now() } } }); });",
    "      }",
    "    });",
    "    writeMsg({ jsonrpc: '2.0', id, result: { seq: 1, terminals: [] } });",
    "    return;",
    "  }",
    "  if (method === 'hello') { writeMsg({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' } } }); return; }",
    "  if (method === 'terminal.list') { writeMsg({ jsonrpc: '2.0', id, result: { terminals: [], hidden_finished: 0, machines: [] } }); return; }",
    "  if (method === 'machine.list') { writeMsg({ jsonrpc: '2.0', id, result: { machines: [] } }); return; }",
    "  if (method === 'terminal.run') {",
    "    const address = 't' + String(Date.now() % 100000) + String(Math.floor(Math.random() * 90 + 10));",
    "    const argv = Array.isArray(params?.argv) ? params.argv : [];",
    "    const term = { address, name: params?.name ?? address, labels: params?.labels ?? {}, argv, cwd: params?.cwd ?? '', state: 'live', created_ms: Date.now(), title: '', turn: 0, reported: false, status: null, status_ms: 0, foreground: null };",
    "    pushRelay({ kind: 'spawn', term, env: params?.env ?? {} }, () => { writeMsg({ jsonrpc: '2.0', id, result: term }); });",
    "  }",
    "});",
  ].join("\n");
  await writeExecutableStub(binPath, `${script}\n`);
  return binPath;
}

async function prepareIsolatedLaunchEnv() {
  const root = await mkdtemp(join(tmpdir(), "orca-seg5-e2e-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const sessionName = `orca-seg5-e2e-${String(process.pid)}-${Date.now().toString(36)}`;
  const sessionDumpFile = join(root, "hc-session.json");
  const relayPort = await startEventRelay();
  const fakeHc = await writeFakeHcForLaunch(root, sessionDumpFile, relayPort);
  const hcEnv: Record<string, string | undefined> = {
    PATH: process.env["PATH"], HOME: root, ORCA_HOME: join(root, "orca-home"),
    ORCA_PORT: "0", ORCA_HC_BIN: fakeHc, HC_SESSION: sessionName,
    SSH_AUTH_SOCK: "/tmp/owner-ssh.sock", DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/owner-dbus",
    GITHUB_TOKEN: "ghp_owner_secret",
  };
  const claudeCrashOut = join(root, "claude-crash.json");
  const claudeLiveOut = join(root, "claude-live.json");
  const agyOut = join(root, "agy-out.json");
  const claudeStub = join(root, "fake-claude.mjs");
  const agyStub = join(root, "fake-agy.mjs");
  await writeExecutableStub(
    claudeStub,
    `#!/usr/bin/env node\nimport { readFileSync, writeFileSync } from "node:fs";\nconst stay = process.argv.includes("--stay-live");\nconst out = stay ? ${JSON.stringify(claudeLiveOut)} : ${JSON.stringify(claudeCrashOut)};\nconst credFile = process.env.ORCA_HOOK_CREDENTIAL_FILE ?? "";\nconst cred = credFile ? JSON.parse(readFileSync(credFile, "utf8")) : null;\nwriteFileSync(out, JSON.stringify({ argv: process.argv.slice(2), credFile, token: cred?.token ?? null, ssh: process.env.SSH_AUTH_SOCK ?? null, dbus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null, gh: process.env.GITHUB_TOKEN ?? null, pid: process.pid }));\nif (stay) { setInterval(() => {}, 10000); } else { process.exit(1); }\n`,
  );
  await writeExecutableStub(
    agyStub,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(agyOut)}, JSON.stringify({ argv: process.argv.slice(2), credFile: process.env.ORCA_HOOK_CREDENTIAL_FILE ?? null, ssh: process.env.SSH_AUTH_SOCK ?? null }));\n`,
  );
  return { root, hcEnv, sessionName, sessionDumpFile, claudeCrashOut, claudeLiveOut, agyOut, claudeStub, agyStub };
}

it("scrubs secrets, revokes hook credential on exit(1), preserves live hooks on server stop, and launches agy without hooks", async () => {
  const f = await prepareIsolatedLaunchEnv();
  const server = await startServer({ configOptions: { env: f.hcEnv, homeDir: f.root }, claudeBin: f.claudeStub, agyBin: f.agyStub, boardDistDir: "" });
  cleanups.push(() => server.stop());
  const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" };

  const crashRes = await fetch(`${server.baseUrl}${API_PREFIX}/agents/launch`, {
    method: "POST", headers, body: JSON.stringify({ provider: "claude_code", args: ["--permission-mode", "default"], cwd: f.root }),
  });
  expect(crashRes.status).toBe(200);
  expect(parseJson(await crashRes.text(), LaunchAgentOutputSchema).hookInstalled).toBe(true);

  const hcDump = parseJson(await waitForFileContent(f.sessionDumpFile), z.object({ session: z.string(), ssh: z.null(), dbus: z.null(), gh: z.null() }));
  expect(hcDump.session).toBe(f.sessionName);

  const crashCap = parseJson(await waitForFileContent(f.claudeCrashOut), z.object({ argv: z.array(z.string()), credFile: z.string(), token: z.string(), ssh: z.string(), dbus: z.string(), gh: z.string() }));
  expect(crashCap.argv[0]).toBe("--settings");
  expect(crashCap.argv.slice(2)).toEqual(["--permission-mode", "default"]);
  expect([crashCap.ssh, crashCap.dbus, crashCap.gh]).toEqual(["", "", ""]);
  await vi.waitFor(() => {
    expect(existsSync(crashCap.credFile)).toBe(false);
    expect(server.authService.authenticateBearerHeaderWithMeta(`Bearer ${crashCap.token}`)).toBeNull();
  }, { timeout: 5_000, interval: 50 });

  const agyRes = await fetch(`${server.baseUrl}${API_PREFIX}/agents/launch`, {
    method: "POST", headers, body: JSON.stringify({ provider: "agy", args: ["--model", "Gemini 4 Neon"], cwd: f.root }),
  });
  expect(agyRes.status).toBe(200);
  const agyCap = parseJson(await waitForFileContent(f.agyOut), z.object({ argv: z.array(z.string()), credFile: z.string(), ssh: z.string() }));
  expect(agyCap).toEqual({ argv: ["--model", "Gemini 4 Neon"], credFile: "", ssh: "" });

  const liveRes = await fetch(`${server.baseUrl}${API_PREFIX}/agents/launch`, {
    method: "POST", headers, body: JSON.stringify({ provider: "claude_code", args: ["--stay-live"], cwd: f.root }),
  });
  expect(liveRes.status).toBe(200);
  const liveCap = parseJson(await waitForFileContent(f.claudeLiveOut), z.object({ credFile: z.string(), pid: z.number() }));
  cleanups.push(() => { try { process.kill(liveCap.pid, "SIGKILL"); } catch (err: unknown) { if (!(err instanceof Error)) throw err; } return Promise.resolve(); });
  await server.stop();
  expect(existsSync(liveCap.credFile)).toBe(true);
});

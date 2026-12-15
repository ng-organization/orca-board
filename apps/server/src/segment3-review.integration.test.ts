import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  RemoteRepoProjectIdSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { REMOTE_READ_PY, REMOTE_SHELL_DRIVER } from "./adapters/remote-file-slice-reader.ts";
import { REMOTE_PROCESS_CHECK_SH, parseRemoteProcessCheckBuffer } from "./adapters/remote-process-check.ts";
import { REMOTE_LOCATE_PY } from "./adapters/session-locator-remote.ts";
import { isInteractiveBareShell } from "./service/agent-recognition.ts";
import { startServer } from "./index.ts";
import { readLinuxProcessStartTicks } from "./testing/host-process-inspection-test-fixture.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runRemoteDriver(args: readonly string[], env?: NodeJS.ProcessEnv): Buffer {
  return execFileSync("sh", ["-c", REMOTE_SHELL_DRIVER, "_", REMOTE_READ_PY, ...args], {
    ...(env !== undefined ? { env } : {}),
  });
}

function makeNoPythonPath(dir: string): string {
  const binDir = join(dir, "no-py-bin");
  mkdirSync(binDir, { recursive: true });
  for (const cmd of ["sh", "stat", "awk", "tail", "head", "dirname", "basename", "printf", "cat", "ps"]) {
    try {
      const target = execFileSync("which", [cmd], { encoding: "utf8" }).trim();
      if (target.length > 0) symlinkSync(target, join(binDir, cmd));
    } catch (err: unknown) {
      if (!(err instanceof Error)) throw err;
    }
  }
  return binDir;
}

function writeFakeHcForMatrix(dir: string, workDir: string, livePid: number, deadPid: number): string {
  const binPath = join(dir, "fake-hc-matrix");
  const terms = [
    {
      address: "t1", name: "a1", labels: {}, argv: ["claude"], cwd: workDir, state: "live",
      created_ms: Date.parse("2026-12-06T10:00:00.000Z"), title: "", turn: 1, reported: true, pid: livePid,
      status: { state: "done", app: "claude-code" }, status_ms: Date.parse("2026-12-06T10:00:01.000Z"),
      foreground: { pid: livePid, name: "claude", argv: ["claude"], cwd: workDir },
    },
    {
      address: "t2", name: "a2-crashed", labels: {}, argv: ["bash"], cwd: workDir, state: "live",
      created_ms: Date.parse("2026-12-06T10:00:02.000Z"), title: "", turn: 1, reported: true, pid: livePid,
      status: { state: "done", app: "claude-code" }, status_ms: Date.parse("2026-12-06T10:00:03.000Z"),
      foreground: { pid: deadPid, name: "claude", argv: ["claude"], cwd: workDir },
    },
    {
      address: "t3", name: "plain", labels: {}, argv: ["zsh"], cwd: workDir, state: "live",
      created_ms: Date.parse("2026-12-06T10:00:04.000Z"), title: "zsh /opt/custom-home/work", turn: 0,
      reported: false, pid: livePid, status: null,
      foreground: { pid: livePid, name: "/usr/bin/top", argv: ["top"], cwd: workDir },
    },
  ];
  const script = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    `const terminals = ${JSON.stringify(terms)};`,
    "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    "const rl = createInterface({ input: process.stdin });",
    "let subscribed = false;",
    "rl.on('line', (ln) => {",
    "  if (!ln.trim() || subscribed) return;",
    "  const { id, method } = JSON.parse(ln);",
    "  if (method === 'events.subscribe') { subscribed = true; return send({ jsonrpc: '2.0', id, result: { seq: 1, terminals } }); }",
    "  if (method === 'hello') return send({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' } } });",
    "  if (method === 'terminal.list') return send({ jsonrpc: '2.0', id, result: { terminals, hidden_finished: 0, machines: [] } });",
    "  if (method === 'machine.list') return send({ jsonrpc: '2.0', id, result: { machines: [] } });",
    "  if (method === 'terminal.read') return send({ jsonrpc: '2.0', id, result: { text: 'OK', complete: true, how: 'screen', why: null } });",
    "  if (method === 'terminal.send') return send({ jsonrpc: '2.0', id, result: { started: true, status: 'working', turn: 2 } });",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

function headersFor(token?: string, json = false): Record<string, string> {
  return {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
    ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("Review #5/#7: REMOTE_SHELL_DRIVER executes stat/range/tail/safe_read on both python3 and POSIX sh branches", () => {
  const dir = makeTempDir("orca-rem-drv-");
  const rootDir = join(dir, "tool-results");
  mkdirSync(rootDir, { recursive: true });
  const safeFile = join(rootDir, "tu1.txt");
  const outsideFile = join(dir, "outside.txt");
  const linkFile = join(rootDir, "escape.txt");
  writeFileSync(safeFile, "0123456789ABCDEF", "utf8");
  writeFileSync(outsideFile, "SECRET", "utf8");
  symlinkSync(outsideFile, linkFile);

  const envs: readonly NodeJS.ProcessEnv[] = [
    process.env,
    { PATH: makeNoPythonPath(dir) },
  ];
  for (const env of envs) {
    const rangeOut = runRemoteDriver([safeFile, "range", "10", "6"], env).toString("utf8");
    expect(rangeOut.startsWith("OK ")).toBe(true);
    expect(rangeOut.split("\n")[1]).toBe("ABCDEF");

    const safeOk = runRemoteDriver([safeFile, "safe_read", rootDir, "1024"], env).toString("utf8");
    expect(safeOk.split("\n")[1]).toBe("0123456789ABCDEF");

    expect(runRemoteDriver([linkFile, "safe_read", rootDir, "1024"], env).toString("utf8").trim()).toBe("MISSING");
    expect(runRemoteDriver([outsideFile, "safe_read", rootDir, "1024"], env).toString("utf8").trim()).toBe("MISSING");
  }
});

it("Review #1/#7: REMOTE_LOCATE_PY locates real Claude & agy child processes and flags dead foreground PID", async () => {
  const dir = makeTempDir("orca-rem-loc-");
  const fakeHome = join(dir, "home");
  const sessionsDir = join(fakeHome, ".claude", "sessions");
  const presenceDir = join(dir, "agy-data", "presence");
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(presenceDir, { recursive: true });
  const lockFile = join(presenceDir, "conv-live-1.lock");
  writeFileSync(lockFile, "", "utf8");

  const child = spawn(process.execPath, [
    "-e",
    `import("node:fs").then(fs=>{const fd=fs.openSync(${JSON.stringify(lockFile)},"r");console.log("READY");setInterval(()=>fd,60000);});`,
  ]);
  await new Promise<void>((resolve) => {
    child.stdout.once("data", () => { resolve(); });
  });
  const childPid = child.pid ?? 0;
  try {
    const startTicks = readLinuxProcessStartTicks(childPid);
    writeFileSync(
      join(sessionsDir, `${String(childPid)}.json`),
      JSON.stringify({
        sessionId: "cl-real-1",
        ...(startTicks !== null ? { procStart: startTicks } : {}),
        cwd: dir,
      }),
      "utf8",
    );

    const clOut = execFileSync("python3", ["-c", REMOTE_LOCATE_PY, "claude_code", String(childPid), String(childPid), dir], {
      env: { ...process.env, HOME: fakeHome },
      encoding: "utf8",
    });
    expect(parseJson(clOut.trim(), z.object({ kind: z.string(), sessionId: z.string(), foregroundAlive: z.boolean() }))).toEqual({
      kind: "located", sessionId: "cl-real-1", foregroundAlive: true,
    });

    const agyOut = execFileSync("python3", ["-c", REMOTE_LOCATE_PY, "agy", String(childPid), String(childPid), dir], {
      encoding: "utf8",
    });
    expect(parseJson(agyOut.trim(), z.object({ kind: z.string(), sessionId: z.string(), foregroundAlive: z.boolean() }))).toEqual({
      kind: "located", sessionId: "conv-live-1", foregroundAlive: true,
    });
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => { child.once("exit", () => { resolve(); }); });
  }

  const deadOut = execFileSync("python3", ["-c", REMOTE_LOCATE_PY, "claude_code", String(process.pid), String(childPid), dir], {
    env: { ...process.env, HOME: fakeHome },
    encoding: "utf8",
  });
  expect(parseJson(deadOut.trim(), z.object({ kind: z.string(), foregroundAlive: z.boolean() }))).toEqual({
    kind: "empty", foregroundAlive: false,
  });
});

it("Review2 #2: REMOTE_LOCATE_PY allows bash/sh wrapper scripts and blocks bare interactive shells", async () => {
  const dir = makeTempDir("orca-rem-wrap-");
  const scriptPath = join(dir, "wrap.sh");
  writeFileSync(scriptPath, "#!/usr/bin/env bash\necho READY\nsleep 60\n", { encoding: "utf8", mode: 0o755 });
  chmodSync(scriptPath, 0o755);

  const scriptChild = spawn("bash", [scriptPath]);
  const dashCChild = spawn("sh", ["-c", "echo READY; sleep 60"]);
  const bareShell = spawn("bash", ["--noprofile", "--norc", "-s"], { stdio: ["pipe", "pipe", "pipe"] });
  bareShell.stdin.write("echo READY\n");
  await Promise.all([
    new Promise<void>((resolve) => { scriptChild.stdout.once("data", () => { resolve(); }); }),
    new Promise<void>((resolve) => { dashCChild.stdout.once("data", () => { resolve(); }); }),
    new Promise<void>((resolve) => { bareShell.stdout.once("data", () => { resolve(); }); }),
  ]);
  try {
    const checkAlive = (pid: number): boolean => {
      const out = execFileSync("python3", ["-c", REMOTE_LOCATE_PY, "claude_code", String(pid), String(pid), dir], {
        env: { ...process.env, HOME: dir },
        encoding: "utf8",
      });
      return parseJson(out.trim(), z.object({ foregroundAlive: z.boolean() })).foregroundAlive;
    };
    expect(checkAlive(scriptChild.pid ?? 0)).toBe(true);
    expect(checkAlive(dashCChild.pid ?? 0)).toBe(true);
    expect(checkAlive(bareShell.pid ?? 0)).toBe(false);

    // Also verify python3-free REMOTE_PROCESS_CHECK_SH works identically with no python3 in PATH
    const noPyEnv = { PATH: makeNoPythonPath(dir) };
    const runCheck = (pid: number) => {
      const buf = execFileSync("sh", ["-c", REMOTE_PROCESS_CHECK_SH, "_", String(pid)], { env: noPyEnv });
      const parsed = parseRemoteProcessCheckBuffer(buf);
      if (parsed.kind !== "ok") throw new Error("expected ok");
      return parsed.status.alive && !(parsed.status.comm !== null && isInteractiveBareShell(parsed.status.comm, parsed.status.argv));
    };
    expect(runCheck(scriptChild.pid ?? 0)).toBe(true);
    expect(runCheck(dashCChild.pid ?? 0)).toBe(true);
    expect(runCheck(bareShell.pid ?? 0)).toBe(false);
    expect(runCheck(999_999)).toBe(false);
  } finally {
    scriptChild.kill("SIGKILL");
    dashCChild.kill("SIGKILL");
    bareShell.kill("SIGKILL");
    await Promise.all([
      new Promise<void>((resolve) => { scriptChild.once("exit", () => { resolve(); }); }),
      new Promise<void>((resolve) => { dashCChild.once("exit", () => { resolve(); }); }),
      new Promise<void>((resolve) => { bareShell.once("exit", () => { resolve(); }); }),
    ]);
  }
});

it("Review #1/#6/#7: enforces HTTP auth matrix, default HOME scrubbing, and blocks done-state dead PID", async () => {
  const dir = makeTempDir("orca-matrix-");
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await new Promise<void>((resolve) => { deadChild.once("exit", () => { resolve(); }); });
  const deadPid = deadChild.pid ?? 999_999;

  const transcript = join(dir, "s1.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: "hi /opt/custom-home/secret.txt" } })}\n`, "utf8");
  const fakeHc = writeFakeHcForMatrix(dir, workDir, process.pid, deadPid);
  const locator: SessionLocatorPort = {
    locate: (t) => Promise.resolve(
      t.foregroundPid === process.pid
        ? { kind: "located", session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("s1"), filePath: transcript, fullFilePath: null, fileExists: true } }
        : { kind: "empty" },
    ),
  };

  const server = await startServer({
    configOptions: {
      env: {
        HOME: "/opt/custom-home",
        ORCA_HOME: join(dir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: fakeHc,
        HC_SESSION: "orca-matrix-isolated",
      },
    },
    sessionLocator: locator,
  });
  try {
    // 1. Unauthenticated -> 401
    expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation`, { headers: headersFor() })).status).toBe(401);

    // 2. Paired device token -> 200 and default HOME scrubbed without explicit homeDir option
    const code = server.authService.createPairing().code;
    const exchanged = server.authService.exchangePairing({ kind: "one_time_code", code });
    const deviceToken = exchanged.ok ? exchanged.output.token : "";
    const devConv = await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation`, { headers: headersFor(deviceToken) });
    expect(devConv.status).toBe(200);
    expect(await devConv.text()).toContain("~/secret.txt");

    // 3. Done-state agent whose foreground child PID exited -> 409 AGENT_STATUS_NOT_SENDABLE
    const deadSend = await fetch(`${server.baseUrl}/api/agents/m1%3At2/messages`, {
      method: "POST", headers: headersFor(server.ownerToken, true), body: JSON.stringify({ expectedStatus: "new_reply", text: "ls" }),
    });
    expect(deadSend.status).toBe(409);

    // 4. Role identity -> 403 on conversation/actions/screen, plain terminals hidden in GET /api/agents
    const projId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
    const roleToken = server.authService.issueCredential({
      kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: projId, workGroupId: null, issueNumber: null,
    }).token;
    expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation`, { headers: headersFor(roleToken) })).status).toBe(403);
    expect((await fetch(`${server.baseUrl}/api/terminals/m1%3At3/screen`, { headers: headersFor(roleToken) })).status).toBe(403);
    expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/messages`, { method: "POST", headers: headersFor(roleToken, true), body: JSON.stringify({ expectedStatus: "new_reply", text: "x" }) })).status).toBe(403);

    // 5. Standalone agent -> self_only (200 on own m1:t1, 403 on m1:t2, 403 on send/interrupt/screen)
    const saToken = server.authService.issueCredential({
      kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AgentIdSchema.parse("m1:t1"),
    }).token;
    expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation`, { headers: headersFor(saToken) })).status).toBe(200);
    expect((await fetch(`${server.baseUrl}/api/agents/m1%3At2/conversation`, { headers: headersFor(saToken) })).status).toBe(403);
    expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/messages`, { method: "POST", headers: headersFor(saToken, true), body: JSON.stringify({ expectedStatus: "new_reply", text: "x" }) })).status).toBe(403);
    expect((await fetch(`${server.baseUrl}/api/terminals/m1%3At3/screen`, { headers: headersFor(saToken) })).status).toBe(403);
  } finally {
    await server.stop();
  }
});

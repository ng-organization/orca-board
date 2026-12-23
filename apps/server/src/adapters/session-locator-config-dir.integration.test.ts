import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL_MACHINE_CODE, MachineCodeSchema, OutputRefIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createClaudeConversationReader } from "./claude-reader.ts";
import type { LocatedSession, SessionLocateResult, SessionLocateTarget } from "./conversation-types.ts";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "./herdr-types.ts";
import { readIncrementalJsonl } from "./jsonl-cursor-reader.ts";
import { createLocalFileSliceReader } from "./local-file-slice-reader.ts";
import type { ServerLogger } from "./logger.ts";
import { createLocalProcessProbe, type LocalProcessProbe } from "./process-tree.ts";
import { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";
import { createSessionLocator, encodeClaudeProjectDirName } from "./session-locator.ts";

const REMOTE_MACHINE = MachineCodeSchema.parse("m2");
const DECOY_ENV = {
  ANTHROPIC_API_KEY: "canary-anth-env-do-not-leak",
  AWS_SECRET_ACCESS_KEY: "canary-aws-secret-do-not-leak",
  OPENAI_API_KEY: "canary-openai-env-do-not-leak",
} as const;
const FORBIDDEN_TOKENS: readonly string[] = [...Object.keys(DECOY_ENV), ...Object.values(DECOY_ENV)];
const tempRoots: string[] = [];
const spawnedChildren: ChildProcess[] = [];

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) await terminateChild(child);
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

function writeTextFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function resolveProcessStartMarker(pid: number): number {
  if (process.platform === "linux") {
    const raw = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    const ticks = Number.parseInt(raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/u)[19] ?? "", 10);
    if (Number.isSafeInteger(ticks)) return ticks;
  }
  return Date.now();
}

async function spawnFakeClaude(homeDir: string, claudeConfigDir?: string): Promise<{
  readonly child: ChildProcess; readonly pid: number; readonly procStart: number;
}> {
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin", HOME: homeDir, ...DECOY_ENV,
    ...(claudeConfigDir !== undefined ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
  };
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], env });
  spawnedChildren.push(child);
  await once(child, "spawn");
  if (child.pid === undefined) throw new Error("Failed to obtain child PID");
  return { child, pid: child.pid, procStart: resolveProcessStartMarker(child.pid) };
}

function writeDialogueJsonl(claudeHomeDir: string, cwd: string, sessionId: string, replyText: string): string {
  const filePath = join(claudeHomeDir, "projects", encodeClaudeProjectDirName(cwd), `${sessionId}.jsonl`);
  const lines = [
    { type: "user", timestamp: "2026-12-22T10:00:01.000Z", message: { content: "Verify config dir lookup." } },
    {
      type: "assistant", timestamp: "2026-12-22T10:00:02.000Z",
      message: {
        model: "claude-opus-4-6",
        usage: { input_tokens: 120_000, cache_read_input_tokens: 30_000, output_tokens: 128 },
        content: [{ type: "text", text: replyText }],
      },
    },
  ];
  writeTextFile(filePath, lines.map((item) => `${JSON.stringify(item)}\n`).join(""));
  return filePath;
}

function writeRegistration(configDir: string, pid: number, sessionId: string, cwd: string, procStart?: number): void {
  const payload = { sessionId, pid, cwd, ...(procStart !== undefined ? { procStart } : {}) };
  writeTextFile(join(configDir, "sessions", `${String(pid)}.json`), JSON.stringify(payload));
}

function createSpyLogger(): { readonly logger: ServerLogger; readonly calls: readonly unknown[] } {
  const calls: unknown[] = [];
  const push = (level: string, event: string, fields?: unknown): void => { calls.push({ level, event, fields }); };
  return {
    calls,
    logger: {
      operation: (a, f) => { push("operation", a, f); }, usage: (m, c) => { push("usage", m, c); },
      debug: (e, f) => { push("debug", e, f); }, info: (e, f) => { push("info", e, f); },
      warn: (e, f) => { push("warn", e, f); }, error: (e, f) => { push("error", e, f); },
      registerRemoteMachines: (entries) => { push("machines", "register", entries); }, getDroppedCount: () => 0,
    },
  };
}

function createPythonHerdrClient(remoteHomeDir: string): {
  readonly herdrClient: HerdrClientPort; readonly captures: readonly unknown[];
} {
  const captures: unknown[] = [];
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: remoteHomeDir };
  const execOnMachine = (params: RemoteExecParams): Promise<HerdrExecResult> =>
    new Promise((done) => {
      const [bin, ...args] = params.argv;
      if (bin === undefined) throw new Error("Expected non-empty remote argv");
      execFile(bin, args, { env, timeout: 4_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const timedOut = err !== null && err.killed === true;
        const code = timedOut ? null : err === null ? 0 : typeof err.code === "number" ? err.code : 1;
        captures.push({ stdout, stderr, code });
        done(fakeHcExecResult({ stdout, stderr, code, timedOut }));
      });
    });
  return {
    captures,
    herdrClient: {
      start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine, isConnected: () => true, close: vi.fn(),
    },
  };
}

interface ConfigDirHarness {
  readonly root: string; readonly homeDir: string; readonly claudeHomeDir: string; readonly cwd: string;
  readonly realProbe: LocalProcessProbe; readonly herdrClient: HerdrClientPort;
  readonly locateLocal: (pid: number, customProbe?: LocalProcessProbe) => Promise<SessionLocateResult>;
  readonly locateRemote: (pid: number) => Promise<SessionLocateResult>;
  readonly assertZeroLeak: (...extra: readonly unknown[]) => void;
}

function createHarness(prefix: string): ConfigDirHarness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  const homeDir = join(root, "home");
  const claudeHomeDir = join(homeDir, ".claude");
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  const spy = createSpyLogger();
  const realProbe = createLocalProcessProbe({ logger: spy.logger });
  const { herdrClient, captures } = createPythonHerdrClient(homeDir);
  const remoteQueue = new PerMachineSerialQueue();
  const defaultLocator = createSessionLocator({
    herdrClient, remoteQueue, remoteExecTimeoutSeconds: 5, claudeHomeDir, localProbe: realProbe,
  });
  const localTarget = (pid: number): SessionLocateTarget => ({
    provider: "claude_code", machineCode: LOCAL_MACHINE_CODE, hcMachineName: null,
    machineConnected: true, rootPid: pid, foregroundPid: pid, cwd,
  });
  const remoteTarget = (pid: number): SessionLocateTarget => ({
    provider: "claude_code", machineCode: REMOTE_MACHINE, hcMachineName: "remote-box",
    machineConnected: true, rootPid: pid, foregroundPid: pid, cwd,
  });
  return {
    root, homeDir, claudeHomeDir, cwd, realProbe, herdrClient,
    locateLocal: (pid, customProbe) => (customProbe === undefined
      ? defaultLocator
      : createSessionLocator({ herdrClient, remoteQueue, remoteExecTimeoutSeconds: 5, claudeHomeDir, localProbe: customProbe })
    ).locate(localTarget(pid)),
    locateRemote: (pid) => locateRemoteSession({ target: remoteTarget(pid), herdrClient, remoteQueue, timeoutSeconds: 5 }),
    assertZeroLeak: (...extra) => {
      const serialized = JSON.stringify([extra, captures, spy.calls]);
      expect(FORBIDDEN_TOKENS.filter((token) => serialized.includes(token))).toEqual([]);
    },
  };
}

function requireLocatedSession(result: SessionLocateResult): LocatedSession {
  expect(result.kind).toBe("located");
  if (result.kind !== "located") throw new Error(`Expected located session, received ${result.kind}`);
  return result.session;
}

async function readParsedClaudeDialogue(session: LocatedSession): Promise<{
  readonly replies: readonly string[]; readonly usedTokens: number | null;
}> {
  const sliced = await readIncrementalJsonl(createLocalFileSliceReader(), session.filePath, null);
  const reader = createClaudeConversationReader();
  const replies: string[] = [];
  let usedTokens: number | null = null;
  for (const line of sliced.lines) {
    const effects = reader.parseLine(line.text, {
      sessionId: session.sessionId, byteOffset: line.startOffset, filePath: session.filePath,
      fullFilePath: session.fullFilePath, homeDir: "/virtual-clean-home",
      registerOutput: () => OutputRefIdSchema.parse("out-cfg-dir"),
    });
    for (const effect of effects) {
      if (effect.kind === "append" && effect.block.kind === "assistant_reply") replies.push(effect.block.text);
      if (effect.kind === "telemetry" && effect.update.usedTokens !== undefined) usedTokens = effect.update.usedTokens;
    }
  }
  return { replies, usedTokens };
}

it("locates local session via process CLAUDE_CONFIG_DIR, reads shared projects dialogue and context tokens, and leaks zero other env vars", async () => {
  const h = createHarness("orca-cfg-local-");
  const customConfigDir = join(h.root, "cswap-acct-local");
  const proc = await spawnFakeClaude(h.homeDir, customConfigDir);
  writeRegistration(customConfigDir, proc.pid, "sess-local-cswap-1", h.cwd, proc.procStart);
  const expectedJsonl = writeDialogueJsonl(h.claudeHomeDir, h.cwd, "sess-local-cswap-1", "LOCAL_CSWAP_REPLY_OK");

  const located = await h.locateLocal(proc.pid);
  h.assertZeroLeak(located);

  const session = requireLocatedSession(located);
  expect(session.fileExists).toBe(true);
  expect(session.sessionId).toBe("sess-local-cswap-1");
  expect(session.filePath).toBe(expectedJsonl);

  const parsed = await readParsedClaudeDialogue(session);
  expect(parsed.replies).toContain("LOCAL_CSWAP_REPLY_OK");
  expect(parsed.usedTokens).toBe(150_000);
  h.assertZeroLeak(located, parsed);
});

it("locates remote session via REMOTE_LOCATE_PY using target process CLAUDE_CONFIG_DIR without inheriting it into python3 and leaks zero other env vars", async () => {
  const h = createHarness("orca-cfg-remote-");
  const remoteConfigDir = join(h.root, "cswap-acct-remote");
  const proc = await spawnFakeClaude(h.homeDir, remoteConfigDir);
  writeRegistration(remoteConfigDir, proc.pid, "sess-remote-cswap-2", h.cwd, proc.procStart);
  const expectedJsonl = writeDialogueJsonl(h.claudeHomeDir, h.cwd, "sess-remote-cswap-2", "REMOTE_CSWAP_REPLY_OK");

  const located = await h.locateRemote(proc.pid);
  h.assertZeroLeak(located);

  const session = requireLocatedSession(located);
  expect(session.fileExists).toBe(true);
  expect(session.sessionId).toBe("sess-remote-cswap-2");
  expect(session.filePath).toBe(expectedJsonl);

  const parsed = await readParsedClaudeDialogue(session);
  expect(parsed.replies).toContain("REMOTE_CSWAP_REPLY_OK");
  expect(parsed.usedTokens).toBe(150_000);
  h.assertZeroLeak(located, parsed);
});

it("falls back to default claudeHomeDir locally and remotely when CLAUDE_CONFIG_DIR is unset or points to a missing directory", async () => {
  const h = createHarness("orca-cfg-fallback-");
  const unsetProc = await spawnFakeClaude(h.homeDir);
  const missingDirProc = await spawnFakeClaude(h.homeDir, join(h.root, "nonexistent-cfg"));
  writeRegistration(h.claudeHomeDir, unsetProc.pid, "sess-unset-default", h.cwd, unsetProc.procStart);
  writeRegistration(h.claudeHomeDir, missingDirProc.pid, "sess-missing-fallback", h.cwd, missingDirProc.procStart);
  writeDialogueJsonl(h.claudeHomeDir, h.cwd, "sess-unset-default", "DEFAULT_UNSET_OK");
  writeDialogueJsonl(h.claudeHomeDir, h.cwd, "sess-missing-fallback", "MISSING_DIR_OK");

  const [localUnset, remoteUnset, localMissing, remoteMissing] = await Promise.all([
    h.locateLocal(unsetProc.pid),
    h.locateRemote(unsetProc.pid),
    h.locateLocal(missingDirProc.pid),
    h.locateRemote(missingDirProc.pid),
  ]);

  expect(requireLocatedSession(localUnset).sessionId).toBe("sess-unset-default");
  expect(requireLocatedSession(remoteUnset).sessionId).toBe("sess-unset-default");
  expect(requireLocatedSession(localMissing).sessionId).toBe("sess-missing-fallback");
  expect(requireLocatedSession(remoteMissing).sessionId).toBe("sess-missing-fallback");
  h.assertZeroLeak(localUnset, remoteUnset, localMissing, remoteMissing);
});

it("falls back to default claudeHomeDir without throwing or leaking env when CLAUDE_CONFIG_DIR session JSON is corrupt", async () => {
  const h = createHarness("orca-cfg-corrupt-");
  const badConfigDir = join(h.root, "corrupt-cswap-dir");
  const proc = await spawnFakeClaude(h.homeDir, badConfigDir);
  writeTextFile(join(badConfigDir, "sessions", `${String(proc.pid)}.json`), "{ invalid-json");
  writeRegistration(h.claudeHomeDir, proc.pid, "sess-corrupt-fallback", h.cwd, proc.procStart);
  writeDialogueJsonl(h.claudeHomeDir, h.cwd, "sess-corrupt-fallback", "CORRUPT_FALLBACK_OK");

  const [localRes, remoteRes] = await Promise.all([h.locateLocal(proc.pid), h.locateRemote(proc.pid)]);

  expect(requireLocatedSession(localRes).sessionId).toBe("sess-corrupt-fallback");
  expect(requireLocatedSession(remoteRes).sessionId).toBe("sess-corrupt-fallback");
  h.assertZeroLeak(localRes, remoteRes);
});

it("handles missing registration, exited PID, and unreadable process env cleanly with zero env leakage", async () => {
  const h = createHarness("orca-cfg-empty-");
  const emptyConfigDir = join(h.root, "empty-cswap-dir");
  const unregProc = await spawnFakeClaude(h.homeDir, emptyConfigDir);
  const exitedProc = await spawnFakeClaude(h.homeDir, emptyConfigDir);
  await terminateChild(exitedProc.child);

  const [localUnreg, remoteUnreg, localDead, remoteDead] = await Promise.all([
    h.locateLocal(unregProc.pid),
    h.locateRemote(unregProc.pid),
    h.locateLocal(exitedProc.pid),
    h.locateRemote(exitedProc.pid),
  ]);

  const syntheticPid = 999_991;
  writeRegistration(h.claudeHomeDir, syntheticPid, "sess-unreadable-env-default", h.cwd);
  const syntheticLocated = await h.locateLocal(syntheticPid, {
    ...h.realProbe,
    listProcesses: () => Promise.resolve([{ pid: syntheticPid, ppid: 1, startTimeTicks: null, comm: "claude" }]),
  });

  expect(localUnreg).toEqual({ kind: "empty" });
  expect(remoteUnreg.kind).toBe("empty");
  expect(localDead).toEqual({ kind: "empty" });
  expect(remoteDead.kind).toBe("empty");
  expect(requireLocatedSession(syntheticLocated).sessionId).toBe("sess-unreadable-env-default");
  h.assertZeroLeak(localUnreg, remoteUnreg, localDead, remoteDead, syntheticLocated);
});

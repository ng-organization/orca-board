import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import { ServerAlreadyRunningError, startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createRepoWithWorktree(baseDir: string): {
  readonly mainRepo: string;
  readonly worktreeDir: string;
} {
  const mainRepo = join(baseDir, "sample-project");
  const worktreeDir = join(baseDir, "sample-wt");
  execFileSync("git", ["init", "-q", mainRepo]);
  execFileSync("git", ["-C", mainRepo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", mainRepo, "remote", "add", "origin", "git@github.com:example/orca-sample.git"]);
  writeFileSync(join(mainRepo, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["-C", mainRepo, "add", "README.md"]);
  execFileSync("git", ["-C", mainRepo, "commit", "-q", "-m", "init"]);
  execFileSync("git", ["-C", mainRepo, "worktree", "add", "-q", "-b", "feature-wt", worktreeDir]);
  return { mainRepo, worktreeDir };
}

function buildFakeTerminals(mainRepo: string, worktreeDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    {
      address: "t1",
      name: "claude-main",
      labels: {},
      argv: ["claude"],
      cwd: mainRepo,
      state: "live",
      createdMs: Date.parse("2026-12-06T10:00:00.000Z"),
      turn: 1,
      reported: true,
      status: { state: "done", app: "claude-code", msg: "EPHEMERAL_ACTIVITY_NEVER_ON_DISK" },
      statusMs: Date.parse("2026-12-06T10:00:01.000Z"),
      foreground: null,
    },
    {
      address: "t2",
      name: "agy-wt",
      labels: {},
      argv: ["agy"],
      cwd: worktreeDir,
      state: "live",
      createdMs: Date.parse("2026-12-06T10:00:02.000Z"),
      turn: 1,
      reported: true,
      status: { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve Bash: secret_check" },
      statusMs: Date.parse("2026-12-06T10:00:03.000Z"),
      foreground: null,
    },
  ];
}

async function startFakeHcWithAgents(mainRepo: string, worktreeDir: string, envDumpFile: string): Promise<FakeHerdrServerHandle> {
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: buildFakeTerminals(mainRepo, worktreeDir),
    relay: { envDumpFile, envDumpVar: "HC_SESSION" },
  });
}

async function exchangeBrowserToken(server: RunningServer): Promise<string> {
  const codeRes = await fetch(`${server.baseUrl}/api/pairing`, {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${server.ownerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(codeRes.status).toBe(200);
  const { code } = parseJson(await codeRes.text(), z.object({ code: z.string() }));

  const exRes = await fetch(`${server.baseUrl}/api/pairing/exchange`, {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, "content-type": "application/json" },
    body: JSON.stringify({ kind: "one_time_code", code }),
  });
  expect(exRes.status).toBe(200);
  return parseJson(await exRes.text(), z.object({ token: z.string() })).token;
}

const AgentsListSchema = z.object({
  latestSeq: z.number(),
  projects: z.array(z.object({ kind: z.string(), name: z.string(), agents: z.array(z.object({ id: z.string(), status: z.string() })) })),
});

/** The list once every folder has been identified: the server answers before that. */
function listIdentifiedAgents(server: RunningServer, token: string): Promise<z.infer<typeof AgentsListSchema>> {
  return vi.waitFor(async () => {
    const agentsRes = await fetch(`${server.baseUrl}/api/agents`, {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` },
    });
    expect(agentsRes.status).toBe(200);
    const list = parseJson(await agentsRes.text(), AgentsListSchema);
    expect(list.projects.map((project) => project.kind)).not.toContain("resolving");
    return list;
  }, { timeout: 3_000, interval: 25 });
}

async function readSseUntil(url: string, token: string, marker: string): Promise<string> {
  const ac = new AbortController();
  const res = await fetch(url, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let collected = "";
  while (reader !== undefined && !collected.includes(marker)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value instanceof Uint8Array) collected += decoder.decode(chunk.value, { stream: true });
  }
  await reader?.cancel();
  ac.abort();
  return collected;
}

function assertNoSecretsOrActivityOnDisk(server: RunningServer, token: string): void {
  const dbBytes = readFileSync(server.config.paths.dbFile);
  expect(dbBytes.includes("EPHEMERAL_ACTIVITY_NEVER_ON_DISK")).toBe(false);
  expect(dbBytes.includes(token)).toBe(false);
  expect(dbBytes.includes(server.ownerToken)).toBe(false);
  for (const file of readdirSync(server.config.paths.logDir)) {
    const text = readFileSync(join(server.config.paths.logDir, file), "utf8");
    expect(text).not.toContain("EPHEMERAL_ACTIVITY_NEVER_ON_DISK");
    expect(text).not.toContain(token);
    expect(text).not.toContain(server.ownerToken);
  }
}

function createHerdrClientWithConnectedMachine(): HerdrClientPort {
  const machines = [
    { name: "remote-box", target: "via", id: "hc-remote", host: "remote-box", session: "default", version: "1.0.0", state: "connected" as const },
  ];
  return {
    start: async (handlers) => {
      await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines });
    },
    close: () => Promise.resolve(),
    isConnected: () => true,
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines }),
    listMachines: () => Promise.resolve(machines),
    execOnMachine: () => Promise.reject(new Error("no remote exec in this test")),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("groups worktrees, enforces exclusive lock, streams SSE replay, and keeps activity/tokens off disk", async () => {
  const rootDir = makeTempDir("orca-srv-int-");
  const orcaHome = join(rootDir, "orca-home");
  const envDumpFile = join(rootDir, "hc-session.txt");
  const { mainRepo, worktreeDir } = createRepoWithWorktree(rootDir);
  const fakeHerdr = await startFakeHcWithAgents(mainRepo, worktreeDir, envDumpFile);
  const env = { ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fakeHerdr.hcBin, HC_SESSION: "isolated-review-session-55" };

  let server: RunningServer | null = null;
  try {
    server = await startServer({ configOptions: { env } });
    expect(readFileSync(envDumpFile, "utf8")).toBe("isolated-review-session-55");
    await expect(startServer({ configOptions: { env } })).rejects.toThrow(ServerAlreadyRunningError);
    const token = await exchangeBrowserToken(server);

    const list = await listIdentifiedAgents(server, token);
    expect(list.projects).toHaveLength(1);
    expect(list.projects[0]?.kind).toBe("remote_repo");
    expect(list.projects[0]?.name).toBe("orca-sample");
    expect(list.projects[0]?.agents.map((a) => `${a.id}:${a.status}`)).toEqual(["m1:t2:waiting", "m1:t1:new_reply"]);

    const markRes = await fetch(`${server.baseUrl}/api/agents/m1:t1/read`, {
      method: "POST",
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(markRes.status).toBe(200);

    const ssePayload = await readSseUntil(`${server.baseUrl}/api/events?afterSeq=${String(list.latestSeq)}`, token, '"kind":"agent_activity"');
    expect(ssePayload).toContain('"kind":"agent_upserted"');
    expect(ssePayload).toContain('"status":"idle"');
    expect(ssePayload).toContain("EPHEMERAL_ACTIVITY_NEVER_ON_DISK");
    assertNoSecretsOrActivityOnDisk(server, token);
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr.close();
  }
});

// 后台只听 127.0.0.1 上自己那一个端口（ADR 0013）：启动时多开任何一个监听都算错。
it("opens exactly one listener on startup: its own HTTP port", async () => {
  const rootDir = makeTempDir("orca-srv-listen-");
  const listenSpy = vi.spyOn(Server.prototype, "listen");
  let server: RunningServer | null = null;
  try {
    server = await startServer({
      configOptions: { env: { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0" }, homeDir: rootDir },
      herdrClient: createHerdrClientWithConnectedMachine(),
    });
    expect(listenSpy).toHaveBeenCalledTimes(1);
    expect((await fetch(`${server.baseUrl}/health`)).status).toBe(200);
  } finally {
    listenSpy.mockRestore();
    if (server !== null) await server.stop();
  }
});

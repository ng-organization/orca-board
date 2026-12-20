import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startServer } from "./index.ts";
import { closeHttpServerGracefully, listenHttpServer } from "./server-lifecycle.ts";
import { startFakeHerdrServer, type FakeHerdrTerminalSpec } from "./testing/fake-herdr-server.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTerminal(statusState: "working" | "done", turn: number, cwd: string): FakeHerdrTerminalSpec {
  return {
    address: "t1",
    name: "claude-worker",
    labels: {},
    argv: ["claude"],
    cwd,
    state: "live",
    createdMs: Date.parse("2026-12-06T10:00:00.000Z"),
    turn,
    reported: true,
    status: { state: statusState, app: "claude-code", msg: "" },
    statusMs: Date.parse("2026-12-06T10:00:05.000Z"),
    foreground: null,
  };
}

function parseSseDataEvents(raw: string): readonly Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload.length === 0) continue;
    out.push(parseJson(payload, z.record(z.string(), z.unknown())));
  }
  return out;
}

async function readSseChunkUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
): Promise<string> {
  const decoder = new TextDecoder();
  let collected = "";
  while (!collected.includes(marker)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value instanceof Uint8Array) {
      collected += decoder.decode(chunk.value, { stream: true });
    }
  }
  return collected;
}

async function readSseToEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const decoder = new TextDecoder();
  let collected = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value instanceof Uint8Array) {
      collected += decoder.decode(chunk.value, { stream: true });
    }
  }
  return collected;
}

async function fetchReplayedEvents(
  baseUrl: string,
  ownerToken: string,
  afterSeq: number,
  marker: string,
): Promise<readonly Record<string, unknown>[]> {
  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/api/events`, {
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${ownerToken}`,
      "last-event-id": String(afterSeq),
    },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  const reader = res.body?.getReader();
  const raw = reader !== undefined ? await readSseChunkUntil(reader, marker) : "";
  await reader?.cancel();
  ac.abort();
  return parseSseDataEvents(raw);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

async function assertHealthOk(baseUrl: string): Promise<void> {
  const health1 = await fetch(`${baseUrl}/health`);
  expect(health1.status).toBe(200);
  expect(
    parseJson(
      await health1.text(),
      z.object({ ok: z.boolean(), shuttingDown: z.boolean(), pid: z.number().int().positive(), startedAt: z.string() }),
    ),
  ).toMatchObject({ ok: true, shuttingDown: false });
}

it("drains SSE cleanly on graceful stop and replays pre-stop and downtime events after restart", async () => {
  const root = makeTempDir("orca-graceful-restart-");
  const orcaHome = join(root, "orca-home");
  const fakeHerdr = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: [makeTerminal("done", 1, root)],
  });
  try {
    const env = {
      HOME: root,
      ORCA_HOME: orcaHome,
      ORCA_HC_BIN: fakeHerdr.hcBin,
      ORCA_PORT: "0",
      HC_SESSION: "graceful-restart-test",
    };

    const server1 = await startServer({ configOptions: { env } });
    const fixedEnv = { ...env, ORCA_PORT: String(server1.port) };
    await assertHealthOk(server1.baseUrl);

    const sseRes = await fetch(`${server1.baseUrl}/api/events`, {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server1.ownerToken}` },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    const initialRaw = reader !== undefined ? await readSseChunkUntil(reader, '"kind":"snapshot"') : "";
    const snapshotSeq = z.number().int().parse(parseSseDataEvents(initialRaw)[0]?.["seq"]);

    const markRes = await fetch(`${server1.baseUrl}/api/agents/m1:t1/read`, {
      method: "POST",
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server1.ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(markRes.status).toBe(200);

    const stopPromise = server1.stop();
    const remainingRaw = reader !== undefined ? await readSseToEnd(reader) : "";
    await stopPromise;
    expect(server1.isShuttingDown()).toBe(true);
    expect(existsSync(server1.config.paths.lockFile)).toBe(false);
    expect(remainingRaw).toContain('"kind":"agent_upserted"');

    fakeHerdr.replaceTerminals([makeTerminal("done", 2, root)]);
    const server2 = await startServer({ configOptions: { env: fixedEnv } });
    try {
      const events = await fetchReplayedEvents(server2.baseUrl, server2.ownerToken, snapshotSeq, '"turnSeq":2');
      const upserts = events.filter((ev) => ev["kind"] === "agent_upserted");
      const statuses = upserts.map((ev) => z.object({ status: z.string(), turnSeq: z.number() }).parse(ev["agent"]));
      expect(statuses).toContainEqual({ status: "idle", turnSeq: 1 });
      expect(statuses).toContainEqual({ status: "new_reply", turnSeq: 2 });

      const opLog = readFileSync(join(server2.config.paths.logDir, "operation.jsonl"), "utf8");
      expect(opLog).toContain("server_stopped");
      expect(opLog).toContain("server_started");
    } finally {
      await server2.stop();
    }
  } finally {
    await fakeHerdr.close();
  }
});

it("force-closes stalled in-flight HTTP connections after shutdown grace deadline", async () => {
  const arrived = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<Response>();
  const { server, boundPort } = await listenHttpServer(
    () => {
      arrived.resolve(true);
      return release.promise;
    },
    "127.0.0.1",
    0,
  );

  const stalledFetch = fetch(`http://127.0.0.1:${String(boundPort)}/slow`).then(
    () => "resolved",
    (err: unknown) => `aborted:${err instanceof Error ? err.message : String(err)}`,
  );
  await arrived.promise;

  const outcome = await closeHttpServerGracefully(server, 80);
  expect(outcome.forced).toBe(true);
  release.resolve(new Response("late", { status: 200 }));
  expect(await stalledFetch).toMatch(/^aborted:/u);
});

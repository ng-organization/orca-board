import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ConversationSessionIdSchema,
  MAX_IMAGE_UPLOAD_BYTES,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

const tempDirs: string[] = [];
const SECRET_CONV_BODY = "CONVERSATION_BODY_NEVER_PERSISTED_IN_DB_OR_LOGS";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildFakeSeg3Terminals(workDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    {
      address: "t1", name: "claude-live", labels: {}, argv: ["claude"], cwd: workDir, state: "live",
      createdMs: Date.parse("2026-12-06T10:00:00.000Z"), turn: 1, reported: true, pid: process.pid, screen: "SCREEN_OK",
      status: { state: "working", app: "claude-code" }, statusMs: Date.parse("2026-12-06T10:00:01.000Z"),
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
    },
    {
      address: "t2", name: "claude-waiting", labels: {}, argv: ["claude"], cwd: workDir, state: "live",
      createdMs: Date.parse("2026-12-06T10:00:02.000Z"), turn: 1, reported: true, pid: 200, screen: "SCREEN_OK",
      status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Approve?" },
      statusMs: Date.parse("2026-12-06T10:00:03.000Z"),
      foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: workDir },
    },
    {
      address: "t3", name: "plain-shell", labels: {}, argv: ["zsh"], cwd: workDir, state: "live",
      createdMs: Date.parse("2026-12-06T10:00:04.000Z"), turn: 0, screen: "SCREEN_OK",
      reported: false, pid: 300, status: null,
      foreground: { pid: 301, name: "/usr/bin/htop", argv: ["htop"], cwd: workDir },
    },
  ];
}

const PutParamsSchema = z.object({ name: z.string(), data: z.string() });
const SendParamsSchema = z.object({ text: z.string() });

async function startFakeSeg3Hc(workDir: string, stagedDir: string, transcriptPath: string): Promise<FakeHerdrServerHandle> {
  let sendAttempted = false;
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: buildFakeSeg3Terminals(workDir),
    handlers: {
      "terminal.put": (params) => {
        const parsed = PutParamsSchema.parse(params);
        const p = join(stagedDir, parsed.name);
        const buf = Buffer.from(parsed.data, "base64");
        writeFileSync(p, buf);
        return { path: p, bytes: buf.length };
      },
      "terminal.send": (params) => {
        if (!sendAttempted) {
          sendAttempted = true;
          throw Object.assign(new Error("settling"), { code: -32000, data: { kind: "unavailable" } });
        }
        const parsed = SendParamsSchema.parse(params);
        appendFileSync(transcriptPath, `${JSON.stringify({ type: "user", message: { content: parsed.text } })}\n`);
        return { started: true, status: "working", turn: 2 };
      },
      "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
    },
  });
}

function authHeaders(token: string, json = false): Record<string, string> {
  return {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

function assertConversationBodyOffDisk(server: RunningServer): void {
  expect(readFileSync(server.config.paths.dbFile).includes(SECRET_CONV_BODY)).toBe(false);
  for (const file of readdirSync(server.config.paths.logDir)) {
    expect(readFileSync(join(server.config.paths.logDir, file), "utf8")).not.toContain(SECRET_CONV_BODY);
  }
}

async function exerciseConversationAndScreenEndpoints(server: RunningServer): Promise<void> {
  const agentsRes = await fetch(`${server.baseUrl}/api/agents`, { headers: authHeaders(server.ownerToken) });
  expect(agentsRes.status).toBe(200);
  const agentsBody = parseJson(
    await agentsRes.text(),
    z.object({ projects: z.array(z.object({ terminals: z.array(z.object({ id: z.string(), command: z.string().nullable() })) })) }),
  );
  expect(agentsBody.projects[0]?.terminals).toEqual([expect.objectContaining({ id: "m1:t3", command: "htop" })]);

  const screenRes = await fetch(`${server.baseUrl}/api/terminals/m1%3At3/screen?lines=20`, { headers: authHeaders(server.ownerToken) });
  expect(screenRes.status).toBe(200);
  expect(parseJson(await screenRes.text(), z.object({ content: z.string(), incomplete: z.boolean() }))).toEqual({
    content: "SCREEN_OK", incomplete: false,
  });

  const convRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation`, { headers: authHeaders(server.ownerToken) });
  expect(convRes.status).toBe(200);
  const conv = parseJson(
    await convRes.text(),
    z.object({ mode: z.literal("conversation"), blocks: z.array(z.object({ kind: z.string(), text: z.string().optional() })) }),
  );
  expect(conv.blocks[0]?.text).toContain(SECRET_CONV_BODY);

  const badCurRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation?beforeCursor=bad`, { headers: authHeaders(server.ownerToken) });
  expect(badCurRes.status).toBe(400);

  const sessRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation/sessions`, { headers: authHeaders(server.ownerToken) });
  expect(sessRes.status).toBe(200);
  expect(parseJson(await sessRes.text(), z.object({ sessions: z.array(z.object({ sessionId: z.string() })) })).sessions[0]?.sessionId).toBe("sess-int-1");
}

async function exerciseImageSendAndInterrupt(server: RunningServer): Promise<{ readonly sseText: string; readonly messageId: string }> {
  const waitingRes = await fetch(`${server.baseUrl}/api/agents/m1%3At2/messages`, {
    method: "POST", headers: authHeaders(server.ownerToken, true), body: JSON.stringify({ expectedStatus: "idle", text: "blocked" }),
  });
  expect(waitingRes.status).toBe(409);

  const badMimeForm = new FormData();
  badMimeForm.set("file", new File([new Uint8Array([1, 2])], "bad.txt", { type: "text/plain" }));
  expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/images`, { method: "POST", headers: authHeaders(server.ownerToken), body: badMimeForm })).status).toBe(415);

  const bigForm = new FormData();
  bigForm.set("file", new File([new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)], "big.png", { type: "image/png" }));
  expect((await fetch(`${server.baseUrl}/api/agents/m1%3At1/images`, { method: "POST", headers: authHeaders(server.ownerToken), body: bigForm })).status).toBe(413);

  const okForm = new FormData();
  okForm.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "ok.png", { type: "image/png" }));
  const upRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/images`, { method: "POST", headers: authHeaders(server.ownerToken), body: okForm });
  expect(upRes.status).toBe(200);
  const { imageId } = parseJson(await upRes.text(), z.object({ imageId: z.string() }));

  // First send hits unavailable -> 503 retryable; retry succeeds -> 200
  const retryRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/messages`, {
    method: "POST", headers: authHeaders(server.ownerToken, true), body: JSON.stringify({ expectedStatus: "working", text: "hello live", imageIds: [imageId] }),
  });
  expect(retryRes.status).toBe(503);

  const ac = new AbortController();
  const sseRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/conversation/events`, {
    headers: authHeaders(server.ownerToken), signal: ac.signal,
  });
  expect(sseRes.status).toBe(200);

  const sendRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/messages`, {
    method: "POST", headers: authHeaders(server.ownerToken, true), body: JSON.stringify({ expectedStatus: "working", text: "hello live", imageIds: [imageId] }),
  });
  expect(sendRes.status).toBe(200);
  const { messageId } = parseJson(await sendRes.text(), z.object({ messageId: z.string(), deliveryState: z.literal("queued") }));

  // Read SSE until delivery "read" confirmation arrives
  const reader = sseRes.body?.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  while (reader !== undefined && !sseText.includes('"deliveryState":"read"')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value instanceof Uint8Array) sseText += decoder.decode(chunk.value, { stream: true });
  }
  await reader?.cancel();
  ac.abort();
  expect(sseText).toContain(messageId);

  const intRes = await fetch(`${server.baseUrl}/api/agents/m1%3At1/interrupt`, {
    method: "POST", headers: authHeaders(server.ownerToken, true), body: JSON.stringify({ confirmed: true }),
  });
  expect(intRes.status).toBe(200);
  expect(parseJson(await intRes.text(), z.object({ outcome: z.string() }))).toEqual({ outcome: "interrupted" });
  return { sseText, messageId };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("serves all Segment 3 HTTP/SSE endpoints end-to-end with isolated fake hc and keeps conversation body off disk", async () => {
  const dir = makeTempDir("orca-seg3-int-");
  const orcaHome = join(dir, "orca-home");
  const workDir = join(dir, "work");
  const stagedDir = join(dir, "staged");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stagedDir, { recursive: true });

  const transcriptPath = join(dir, "sess-int-1.jsonl");
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: "user", message: { content: SECRET_CONV_BODY } })}\n`,
    "utf8",
  );
  const fakeHerdr = await startFakeSeg3Hc(workDir, stagedDir, transcriptPath);
  const sessionLocator: SessionLocatorPort = {
    locate: (target) =>
      Promise.resolve(
        target.rootPid === process.pid
          ? {
              kind: "located",
              session: {
                provider: "claude_code",
                sessionId: ConversationSessionIdSchema.parse("sess-int-1"),
                filePath: transcriptPath,
                fullFilePath: null,
                fileExists: true,
              },
            }
          : { kind: "empty" },
      ),
  };

  let server: RunningServer | null = null;
  try {
    server = await startServer({
      configOptions: {
        env: {
          ORCA_HOME: orcaHome,
          ORCA_PORT: "0",
          ORCA_HC_BIN: fakeHerdr.hcBin,
          HC_SESSION: "orca-seg3-int-isolated",
          XDG_RUNTIME_DIR: join(dir, "xdg-rt"),
          XDG_DATA_HOME: join(dir, "xdg-data"),
        },
        homeDir: "/home/dev",
      },
      sessionLocator,
    });
    await exerciseConversationAndScreenEndpoints(server);
    const { sseText, messageId } = await exerciseImageSendAndInterrupt(server);
    expect(sseText).toContain(messageId);
    assertConversationBodyOffDisk(server);
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr.close();
  }
});

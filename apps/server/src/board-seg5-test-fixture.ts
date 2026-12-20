import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  LOCAL_MACHINE_CODE,
  parseJson,
} from "@orca-board/contract";
import { z } from "zod";
import type { RunningServer } from "./index.ts";
import { registerDeferredFakeHerdrServer } from "./testing/fake-herdr-deferred.ts";
import { startFakeHerdrServer, type FakeHerdrTerminalSpec } from "./testing/fake-herdr-server.ts";

export const SEG5_XSS_COMMAND =
  `<img src=x onerror="window.__seg5Xss=1"><script>window.__seg5Xss=2</script>echo <b>safe</b>`;

const SEG5_MANUAL_SCREEN_TEXT =
  "\u001b[33mMANUAL_AGY_PROMPT\u001b[0m\n\u202eAllow?\u202c";

export interface Seg5BrowserFixture {
  readonly orcaHome: string;
  readonly alphaDir: string;
  readonly betaDir: string;
  readonly fakeHcBin: string;
}

function buildSeg5Terminals(alphaDir: string, betaDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    {
      address: "t1",
      name: "claude-alpha",
      labels: {},
      argv: ["claude"],
      cwd: alphaDir,
      state: "live",
      createdMs: Date.parse("2026-12-07T09:50:00.000Z"),
      turn: 1,
      reported: true,
      pid: process.pid,
      screen: SEG5_MANUAL_SCREEN_TEXT,
      status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Waiting approval" },
      statusMs: Date.parse("2026-12-07T10:00:00.000Z"),
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: alphaDir },
    },
    {
      address: "t2",
      name: "agy-manual-beta",
      labels: {},
      argv: ["agy"],
      cwd: betaDir,
      state: "live",
      createdMs: Date.parse("2026-12-07T09:52:00.000Z"),
      turn: 1,
      reported: true,
      pid: 310,
      screen: SEG5_MANUAL_SCREEN_TEXT,
      status: { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve manual step" },
      statusMs: Date.parse("2026-12-07T10:03:00.000Z"),
      foreground: { pid: 311, name: "agy", argv: ["agy"], cwd: betaDir },
    },
    {
      address: "t3",
      name: "claude-login-beta",
      labels: {},
      argv: ["claude"],
      cwd: betaDir,
      state: "live",
      createdMs: Date.parse("2026-12-07T09:54:00.000Z"),
      turn: 1,
      reported: true,
      pid: 320,
      screen: SEG5_MANUAL_SCREEN_TEXT,
      status: { state: "blocked", kind: "auth", app: "claude-code", msg: "Session expired" },
      statusMs: Date.parse("2026-12-07T10:05:00.000Z"),
      foreground: { pid: 321, name: "claude", argv: ["claude"], cwd: betaDir },
    },
  ];
}

function rejectUnknownMethod(): never {
  throw Object.assign(new Error("unknown method"), { code: -32601, data: { kind: "unknown_method" } });
}

function startSeg5FakeHcBin(dir: string, alphaDir: string, betaDir: string): string {
  return registerDeferredFakeHerdrServer(dir, "fake-hc-board-seg5", (portFile) => startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    framed: true,
    terminals: buildSeg5Terminals(alphaDir, betaDir),
    handlers: {
      "terminal.attach": rejectUnknownMethod,
      "machine.exec": rejectUnknownMethod,
    },
    portFile,
    unrefServer: true,
  }));
}

export function createSeg5BrowserFixture(rootDir: string): Seg5BrowserFixture {
  const orcaHome = join(rootDir, "orca-home");
  const alphaDir = join(rootDir, "proj-alpha");
  const betaDir = join(rootDir, "proj-beta");
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  const fakeHcBin = startSeg5FakeHcBin(rootDir, alphaDir, betaDir);
  return { orcaHome, alphaDir, betaDir, fakeHcBin };
}

export function issueSeg5HookToken(server: RunningServer): string {
  return server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: "m1:t1" },
    300,
    { origin: "restricted_hook", boundAgentId: "m1:t1" },
  ).token;
}

export async function registerSeg5Question(
  server: RunningServer,
  hookToken: string,
  payload: unknown,
): Promise<string> {
  const res = await fetch(`${server.baseUrl}/api/questions`, {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${hookToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (res.status !== 200) {
    throw new Error(`register question failed with status ${String(res.status)}`);
  }
  return parseJson(
    await res.text(),
    z.object({ question: z.object({ id: z.string() }) }),
  ).question.id;
}

export async function cancelSeg5Question(
  server: RunningServer,
  hookToken: string,
  questionId: string,
): Promise<void> {
  const res = await fetch(
    `${server.baseUrl}/api/questions/${encodeURIComponent(questionId)}/cancel`,
    {
      method: "POST",
      headers: {
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        authorization: `Bearer ${hookToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "hook_terminated" }),
    },
  );
  if (res.status !== 200) {
    throw new Error(`cancel question failed with status ${String(res.status)}`);
  }
}

export async function waitSeg5QuestionOnce(
  server: RunningServer,
  hookToken: string,
  questionId: string,
): Promise<{ readonly status: string; readonly answer?: unknown }> {
  const res = await fetch(
    `${server.baseUrl}/api/questions/${encodeURIComponent(questionId)}/wait`,
    {
      method: "POST",
      headers: {
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        authorization: `Bearer ${hookToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ timeoutSeconds: 10 }),
    },
  );
  if (res.status !== 200) {
    throw new Error(`wait question failed with status ${String(res.status)}`);
  }
  return parseJson(
    await res.text(),
    z.object({ status: z.string(), answer: z.unknown().optional() }),
  );
}

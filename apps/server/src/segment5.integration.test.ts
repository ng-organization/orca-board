import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import { stageHookAssetsLocal } from "./adapters/hook-assets.ts";
import { API_PREFIX, startServer, type RunningServer } from "./index.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

function createStubHerdrClient(): HerdrClientPort {
  return {
    start: async (h) => { await h.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] }); },
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

async function bootTempServer(port = 0): Promise<RunningServer> {
  const dir = await mkdtemp(join(tmpdir(), "orca-seg5-int-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: dir, ORCA_PORT: String(port) }, homeDir: dir },
    herdrClient: createStubHerdrClient(),
    boardDistDir: "",
  });
  cleanups.push(() => server.stop());
  return server;
}

async function mintBoardDeviceToken(server: RunningServer): Promise<string> {
  const cRes = await fetch(`${server.baseUrl}${API_PREFIX}/pairing`, {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${server.ownerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  const { code } = parseJson(await cRes.text(), z.object({ code: z.string() }));
  const eRes = await fetch(`${server.baseUrl}${API_PREFIX}/pairing/exchange`, {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, "content-type": "application/json" },
    body: JSON.stringify({ kind: "one_time_code", code }),
  });
  return parseJson(await eRes.text(), z.object({ token: z.string() })).token;
}

function spawnHookProcess(scriptPath: string, credFilePath: string, stdinJson: unknown): {
  readonly child: ChildProcess;
  readonly done: Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;
} {
  const child = spawn(process.execPath, [scriptPath], {
    env: { PATH: process.env["PATH"], ORCA_HOOK_CREDENTIAL_FILE: credFilePath },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => outChunks.push(c));
  child.stderr.on("data", (c: Buffer) => errChunks.push(c));
  child.stdin.end(`${JSON.stringify(stdinJson)}\n`);
  const done = new Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>((resolve) => {
    child.once("exit", (code) => {
      resolve({ code: code ?? 1, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: Buffer.concat(errChunks).toString("utf8") });
    });
  });
  return { child, done };
}

function waitForQuestionId(baseUrl: string, token: string): Promise<string> {
  return vi.waitFor(async () => {
    const res = await fetch(`${baseUrl}${API_PREFIX}/questions`, {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` },
    });
    const body = parseJson(await res.text(), z.object({ questions: z.array(z.object({ id: z.string() })) }));
    const first = body.questions[0];
    if (first === undefined) throw new Error("waiting for question");
    return first.id;
  }, { timeout: 3_000, interval: 25 });
}

function apiHeaders(token: string): Record<string, string> {
  return {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

it("runs real .mts PermissionRequest hook over HTTP, rejects CLI owner token, and forces worker session destination", async () => {
  const server = await bootTempServer(0);
  const boardToken = await mintBoardDeviceToken(server);
  const hookCred = server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: "m1:t1" }, 300,
    { origin: "restricted_hook", boundAgentId: "m1:t1" },
  );
  const staged = stageHookAssetsLocal({
    token: hookCred.token, backendUrl: `${server.baseUrl}${API_PREFIX}`, contractVersion: CONTRACT_VERSION,
    isWorkerRole: true, waitWindowSeconds: 5, disconnectGraceMs: 4_000, retryDelayMs: 50,
  });
  cleanups.push(() => rm(staged.dirPath, { recursive: true, force: true }));

  const hook = spawnHookProcess(staged.hookScriptPath, staged.credentialFilePath, {
    tool_name: "Bash", tool_input: { command: "echo ok" },
    permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "echo ok" }], behavior: "allow", destination: "localSettings" }],
  });
  const qid = await waitForQuestionId(server.baseUrl, boardToken);

  const cliReject = await fetch(`${server.baseUrl}${API_PREFIX}/questions/${encodeURIComponent(qid)}/answer`, {
    method: "POST", headers: apiHeaders(server.ownerToken), body: JSON.stringify({ answer: { kind: "approval", decision: "allow" } }),
  });
  expect(cliReject.status).toBe(403);
  expect(parseJson(await cliReject.text(), z.object({ code: z.string() })).code).toBe("BOARD_DEVICE_CREDENTIAL_REQUIRED");

  const okAns = await fetch(`${server.baseUrl}${API_PREFIX}/questions/${encodeURIComponent(qid)}/answer`, {
    method: "POST", headers: apiHeaders(boardToken),
    body: JSON.stringify({ answer: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0] } }),
  });
  expect(okAns.status).toBe(200);

  const result = await hook.done;
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  const out = parseJson(
    result.stdout,
    z.object({ hookSpecificOutput: z.object({ decision: z.object({ behavior: z.literal("allow"), updatedPermissions: z.array(z.object({ destination: z.string() })) }) }) }),
  );
  expect(out.hookSpecificOutput.decision.updatedPermissions[0]?.destination).toBe("session");
});

it("withdraws pending question immediately on SIGTERM and supports role CLI question registration", async () => {
  const server = await bootTempServer(0);
  const boardToken = await mintBoardDeviceToken(server);
  const hookCred = server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: "m1:t2" }, 300,
    { origin: "restricted_hook", boundAgentId: "m1:t2" },
  );
  const staged = stageHookAssetsLocal({
    token: hookCred.token, backendUrl: `${server.baseUrl}${API_PREFIX}`, contractVersion: CONTRACT_VERSION,
    isWorkerRole: false, waitWindowSeconds: 5, disconnectGraceMs: 4_000, retryDelayMs: 50,
  });
  cleanups.push(() => rm(staged.dirPath, { recursive: true, force: true }));

  const hook = spawnHookProcess(staged.hookScriptPath, staged.credentialFilePath, { tool_name: "Write", tool_input: { file_path: "demo.txt" } });
  await waitForQuestionId(server.baseUrl, boardToken);
  hook.child.kill("SIGTERM");

  const termResult = await hook.done;
  expect(termResult.code).toBe(0);
  expect(termResult.stdout).toBe("");

  const roleCred = server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
    projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"), workGroupId: null, issueNumber: null,
  });
  const roleReg = await fetch(`${server.baseUrl}${API_PREFIX}/questions`, {
    method: "POST",
    headers: apiHeaders(roleCred.token),
    body: JSON.stringify({
      source: "cli", kind: "ask_user",
      askUser: { items: [{ question: "Proceed with deploy?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
    }),
  });
  expect(roleReg.status).toBe(200);
  const regOut = parseJson(await roleReg.text(), z.object({ question: z.object({ id: z.string(), source: z.literal("cli") }) }));
  const ansRes = await fetch(`${server.baseUrl}${API_PREFIX}/questions/${encodeURIComponent(regOut.question.id)}/answer`, {
    method: "POST", headers: apiHeaders(boardToken),
    body: JSON.stringify({ answer: { kind: "ask_user", answers: [{ question: "Proceed with deploy?", selectedLabels: ["Yes"] }] } }),
  });
  expect(ansRes.status).toBe(200);
});

it("defaults herdrDispatch to a denied stub when only custom herdrClient is passed and never invokes local hc", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orca-seg5-denied-dispatch-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const markerPath = join(dir, "hc-invoked.marker");
  const canaryHc = join(dir, "canary-hc");
  writeFileSync(
    canaryHc,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "invoked", "utf8");\nprocess.exit(1);\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  chmodSync(canaryHc, 0o755);

  const server = await startServer({
    configOptions: { env: { ORCA_HOME: dir, ORCA_PORT: "0", ORCA_HC_BIN: canaryHc }, homeDir: dir },
    herdrClient: createStubHerdrClient(),
    boardDistDir: "",
  });
  cleanups.push(() => server.stop());

  const launchRes = await fetch(`${server.baseUrl}${API_PREFIX}/agents/launch`, {
    method: "POST",
    headers: apiHeaders(server.ownerToken),
    body: JSON.stringify({ provider: "agy", args: [], isWorkerRole: false }),
  });
  expect(launchRes.status).toBe(502);
  expect(await launchRes.text()).toContain("AGENT_LAUNCH_FAILED");
  expect(existsSync(markerPath)).toBe(false);
});

import { existsSync, readFileSync, statSync } from "node:fs";
import { CONTRACT_VERSION, parseJson, type Segment5BoardEvent } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { CLAUDE_HOOK_TIMEOUT_SECONDS } from "../adapters/hook-assets.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAgentLaunchService } from "./agent-launch-service.ts";
import { createAuthService } from "./auth-service.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, BoardService } from "./board-service.ts";

function emptyBoardStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function makeFakeHerdr(
  failRun: boolean,
  runCalls: HerdrRunParams[],
  execCalls: RemoteExecParams[],
): { readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort } {
  const herdrClient: HerdrClientPort = {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => {
      execCalls.push(params);
      return Promise.resolve(fakeHcExecResult({
        ms: 5,
        stdout: JSON.stringify({
          dir: "/tmp/remote-hook-dir", hookPath: "/tmp/remote-hook-dir/permission-hook.mts",
          settingsPath: "/tmp/remote-hook-dir/claude-settings.json", credPath: "/tmp/remote-hook-dir/hook-credential.json",
        }),
      }));
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  const herdrDispatch: HerdrDispatchPort = {
    sendToTerminal: () => Promise.reject(new Error("unused")),
    runTerminal: (params) => {
      runCalls.push(params);
      if (failRun) return Promise.reject(new Error("spawn_failed"));
      const terminal: HerdrTerminal = {
        address: params.on !== undefined ? `${params.on}/t9` : "t7",
        name: params.name ?? null, parent: null, labels: { ...(params.labels ?? {}) }, argv: [...params.argv],
        cwd: params.cwd ?? "/work", state: "live", created_ms: Date.now(), title: "", turn: 0,
        reported: false, status: null, foreground: null,
      };
      return Promise.resolve(terminal);
    },
  };
  return { herdrClient, herdrDispatch };
}

function makeLaunchFixture(opts?: { readonly failRun?: boolean }) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store, logger, credentialFileStore: null, ownerTokenOverride: null,
  });
  const runCalls: HerdrRunParams[] = [];
  const execCalls: RemoteExecParams[] = [];
  const listeners = new Set<AgentLifecycleListener>();
  const { herdrClient, herdrDispatch } = makeFakeHerdr(opts?.failRun === true, runCalls, execCalls);
  const boardService: BoardService = {
    start: () => Promise.resolve(), stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: new Date().toISOString(), latestSeq: 0, projects: [] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyBoardStream(),
    listMachineStates: () => [{ machineCode: "m2", hcMachineId: "rm2", hcSession: "", hcMachineName: "remote-box", host: "remote", target: "ssh remote", state: "connected" }],
    pollMachinesOnce: () => Promise.resolve(), pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => null, getTerminalRuntime: () => null, notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
  const service = createAgentLaunchService({
    authService, boardService, herdrClient, herdrDispatch, store, logger,
    getLocalApiBaseUrl: () => "http://127.0.0.1:47821/api",
    remoteExecTimeoutSeconds: 10,
  });
  return {
    service, authService, store, runCalls, execCalls,
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

it("launches claude locally with 0600 credential file, --settings timeout=604800, no token in argv, and revokes on exit", async () => {
  const f = makeLaunchFixture();
  const res = await f.service.launchAgent({
    provider: "claude_code", args: ["--permission-mode", "default"], cwd: "/work/demo", isWorkerRole: true,
  });
  expect(res).toMatchObject({
    ok: true,
    output: { agentId: "m1:t7", terminalId: "m1:t7", machineCode: "m1", hcAddress: "t7", provider: "claude_code", hookInstalled: true },
  });
  const call = f.runCalls[0];
  expect(call?.argv[0]).toBe("claude");
  expect(call?.argv[1]).toBe("--settings");
  expect(call?.argv.slice(3)).toEqual(["--permission-mode", "default"]);

  const credPath = call?.env?.["ORCA_HOOK_CREDENTIAL_FILE"] ?? "";
  expect(existsSync(credPath)).toBe(true);
  expect(statSync(credPath).mode & 0o777).toBe(0o600);
  const cred = parseJson(
    readFileSync(credPath, "utf8"),
    z.object({ token: z.string(), backendUrl: z.string(), contractVersion: z.string(), isWorkerRole: z.boolean() }),
  );
  expect(cred.contractVersion).toBe(CONTRACT_VERSION);
  expect(cred.isWorkerRole).toBe(true);
  expect(call?.argv.join(" ")).not.toContain(cred.token);

  const settings = parseJson(
    readFileSync(call?.argv[2] ?? "", "utf8"),
    z.object({ hooks: z.object({ PermissionRequest: z.array(z.object({ hooks: z.array(z.object({ timeout: z.number(), command: z.string() })) })) }) }),
  );
  expect(settings.hooks.PermissionRequest[0]?.hooks[0]?.timeout).toBe(CLAUDE_HOOK_TIMEOUT_SECONDS);
  expect(settings.hooks.PermissionRequest[0]?.hooks[0]?.command).not.toContain(cred.token);

  expect(f.authService.authenticateBearerHeaderWithMeta(`Bearer ${cred.token}`)).toMatchObject({
    identity: { kind: "standalone_agent", machineCode: "m1", agentId: "m1:t7" },
    origin: "restricted_hook",
    boundAgentId: "m1:t7",
    isWorkerRole: true,
  });

  f.emitLifecycle({ kind: "removed", agentId: "m1:t7" });
  expect(f.authService.authenticateBearerHeaderWithMeta(`Bearer ${cred.token}`)).toBeNull();
  expect(existsSync(credPath)).toBe(false);
  f.service.close();
  f.store.close();
});

it("launches agy without hooks, forwards args verbatim, and stages remote claude over machine.exec", async () => {
  const f = makeLaunchFixture();
  const agyRes = await f.service.launchAgent({
    provider: "agy", args: ["--model", "Gemini 4 Neon"], cwd: "/work/demo", isWorkerRole: false,
  });
  expect(agyRes).toMatchObject({ ok: true, output: { hookInstalled: false, provider: "agy" } });
  expect(f.runCalls[0]?.argv).toEqual(["agy", "--model", "Gemini 4 Neon"]);
  expect(f.runCalls[0]?.env?.["ORCA_HOOK_CREDENTIAL_FILE"]).toBe("");
  expect(f.runCalls[0]?.env?.["SSH_AUTH_SOCK"]).toBe("");

  const remoteNoUrl = await f.service.launchAgent({
    provider: "claude_code", args: [], machine: "remote-box", isWorkerRole: false,
  });
  expect(remoteNoUrl).toMatchObject({ ok: false, code: "AGENT_LAUNCH_FAILED" });

  const remoteOk = await f.service.launchAgent({
    provider: "claude_code", args: ["--continue"], machine: "remote-box",
    hookBackendUrl: "https://backend.example.invalid/api", isWorkerRole: false,
  });
  expect(remoteOk).toMatchObject({ ok: true, output: { agentId: "m2:t9", hookInstalled: true } });
  expect(f.execCalls).toHaveLength(1);
  expect(f.execCalls[0]?.inputBase64).toBeDefined();
  expect(f.runCalls[1]?.on).toBe("remote-box");

  f.service.close();
  f.store.close();
});

it("cleans up staged local hook assets if terminal.run fails", async () => {
  const f = makeLaunchFixture({ failRun: true });
  const res = await f.service.launchAgent({ provider: "claude_code", args: [], isWorkerRole: false });
  expect(res).toMatchObject({ ok: false, code: "AGENT_LAUNCH_FAILED" });
  const credPath = f.runCalls[0]?.env?.["ORCA_HOOK_CREDENTIAL_FILE"] ?? "";
  expect(credPath.length).toBeGreaterThan(0);
  expect(existsSync(credPath)).toBe(false);
  f.service.close();
  f.store.close();
});

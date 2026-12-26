import { expect, it, vi } from "vitest";
import type { z } from "zod";
import {
  CLAUDE_SLASH_COMMANDS_PROBE_ARGS,
  RemoteExecCommandDeniedError,
  assertRemoteExecCommandAllowed,
} from "./herdr-actions.ts";
import { createHerdrClient } from "./herdr-client.ts";
import {
  HerdrDispatchDeniedError,
  assertHerdrRpcMethodAllowed,
  type HerdrConnection,
  type HerdrConnectionOptions,
} from "./herdr-connection.ts";
import {
  HerdrUnsafeKeyError,
  createDeniedHerdrDispatch,
  createHerdrDispatch,
} from "./herdr-dispatch.ts";
import { fakeHcExecWireResult } from "./herdr-exec-test-fixture.ts";
import { createNoopLogger } from "./logger.ts";

function makeFakeConnection(
  onCall: (method: string, params: Record<string, unknown>) => unknown,
): { readonly conn: HerdrConnection; readonly closeSpy: ReturnType<typeof vi.fn> } {
  let closed = false;
  const closeSpy = vi.fn(() => {
    closed = true;
    return Promise.resolve();
  });
  const conn: HerdrConnection = {
    call<T>(
      method: string,
      params: Record<string, unknown>,
      resultSchema: z.ZodType<T>,
    ): Promise<T> {
      return Promise.resolve(resultSchema.parse(onCall(method, params)));
    },
    isClosed(): boolean {
      return closed;
    },
    close: closeSpy,
  };
  return { conn, closeSpy };
}

it("denies write dispatch methods on non-dispatch connections by default while allowing read-only methods", () => {
  for (const method of [
    "terminal.send",
    "terminal.run",
    "terminal.keys",
    "terminal.kill",
    "terminal.rm",
    "doc.set",
    "file.write",
  ]) {
    expect(() => {
      assertHerdrRpcMethodAllowed(method, false);
    }).toThrow(HerdrDispatchDeniedError);
    expect(() => {
      assertHerdrRpcMethodAllowed(method, true);
    }).not.toThrow();
  }
  for (const allowed of [
    "terminal.list",
    "terminal.read",
    "terminal.put",
    "terminal.interrupt",
    "terminal.wait",
    "doc.get",
    "file.read",
    "machine.exec",
  ]) {
    expect(() => {
      assertHerdrRpcMethodAllowed(allowed, false);
    }).not.toThrow();
  }
});

it("createHerdrDispatch routes sendToTerminal, sendTerminalKeys, and runTerminal on dedicated connections and enforces key allowlist", async () => {
  const calls: { readonly label: string; readonly method: string; readonly params: Record<string, unknown> }[] = [];
  const closeSpies: ReturnType<typeof vi.fn>[] = [];
  const dispatch = createHerdrDispatch({
    bin: "fake-hc",
    logger: createNoopLogger(),
    openConnection(opts: HerdrConnectionOptions): HerdrConnection {
      const { conn, closeSpy } = makeFakeConnection((method, params) => {
        calls.push({ label: opts.label, method, params });
        if (method === "terminal.send") {
          return { started: true, status: "working", turn: 3 };
        }
        if (method === "terminal.keys") {
          return { status: "working", turn: 4 };
        }
        return {
          address: "t9", name: "w1", labels: {}, argv: ["claude"], cwd: "/work",
          state: "live", created_ms: 1000, title: "", turn: 0, reported: false,
          status: null, foreground: null,
        };
      });
      closeSpies.push(closeSpy);
      return conn;
    },
  });

  const sendRes = await dispatch.sendToTerminal({ terminal: "t1", text: "hello", ifStatus: "idle" });
  expect(sendRes).toEqual({ started: true, status: "working", turn: 3 });

  const keysRes = await dispatch.sendTerminalKeys?.({ terminal: "t1", keys: ["Down", "space", "enter"] });
  expect(keysRes).toEqual({ status: "working", turn: 4 });
  expect(calls[1]?.params).toEqual({ terminal: "t1", keys: ["down", "space", "enter"] });

  for (const unsafe of [[], ["no thanks"], ["rm -rf /"], ["tab"], ["esc"], ["escape"], ["left"], ["right"], ["return"], ["1"], ["2"], ["9"], ["0"], ["10"], ["a"], ["enter\n"], [" up"]]) {
    await expect(dispatch.sendTerminalKeys?.({ terminal: "t1", keys: unsafe })).rejects.toThrow(HerdrUnsafeKeyError);
  }

  const term = await dispatch.runTerminal({ argv: ["claude"], cwd: "/work", noParent: true });
  expect(term.address).toBe("t9");

  expect(calls.map((c) => `${c.label}:${c.method}`)).toEqual(["send:terminal.send", "keys:terminal.keys", "run:terminal.run"]);
  expect(closeSpies).toHaveLength(3);
  expect(closeSpies.every((spy) => spy.mock.calls.length === 1)).toBe(true);
});

it("createDeniedHerdrDispatch rejects all dispatch methods without touching herdr-core", async () => {
  const denied = createDeniedHerdrDispatch("stub_only");
  await expect(denied.sendToTerminal({ terminal: "t1", text: "hi" })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.sendTerminalKeys?.({ terminal: "t1", keys: ["enter"] })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.runTerminal({ argv: ["claude"] })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.killTerminal?.({ terminal: "t1" })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.removeTerminal?.({ terminal: "t1" })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.setDoc?.({ name: "doc", value: {}, version: 0 })).rejects.toThrow(HerdrDispatchDeniedError);
  await expect(denied.writeFile?.({ path: "/tmp/a", dataBase64: "YQ==" })).rejects.toThrow(HerdrDispatchDeniedError);
});

it("blocks AI launchers, herdr binaries, and account-pool spawn subcommands while allowing quota queries", () => {
  const forbiddenArgvs: readonly (readonly string[])[] = [
    [], ["claude"], ["/usr/local/bin/claude", "--print"], ["agy", "--model", "fast"],
    ["antigravity", "--help"], ["antigravity-cli"], ["codex", "exec"],
    ["hc", "send", "t1", "hi"], ["/opt/bin/herdr", "run"], ["herdr-core"],
    ["env", "FOO=1", "claude"], ["sudo", "-u", "ai", "hc", "run", "claude"],
    ["nohup", "/bin/agy"], ["timeout", "-k", "5", "10", "codex"],
    ["cswap"], ["cswap", "run", "1"], ["cswap", "auto", "--json"],
    ["agy-swap"], ["agy-swap", "run", "13", "--", "agy"], ["agy-swap", "--", "agy"],
  ];
  for (const argv of forbiddenArgvs) {
    expect(() => { assertRemoteExecCommandAllowed(argv); }).toThrow(RemoteExecCommandDeniedError);
  }
  const allowedArgvs: readonly (readonly string[])[] = [
    ["cswap", "list", "--json"], ["cswap", "status", "--json"],
    ["agy-swap", "list", "--json", "--cached"], ["agy-swap", "status", "--json"],
    ["agy-swap", "quota", "--json"], ["cswap", "--version"],
    ["git", "-C", "/work", "rev-parse", "--show-toplevel"], ["rm", "-f", "--", "/tmp/staged.png"],
  ];
  for (const argv of allowedArgvs) {
    expect(() => { assertRemoteExecCommandAllowed(argv); }).not.toThrow();
  }
});

it("enforces remote exec command policy inside HerdrClient.execOnMachine before opening a connection", async () => {
  const openSpy = vi.fn(() =>
    makeFakeConnection(() => fakeHcExecWireResult({ stdout: "{}", ms: 2 })).conn,
  );
  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection: openSpy,
  });

  await expect(
    client.execOnMachine({ machineName: "remote1", argv: ["claude"], timeoutSeconds: 5 }),
  ).rejects.toThrow(RemoteExecCommandDeniedError);
  await expect(
    client.execOnMachine({ machineName: "remote1", argv: ["hc", "send", "t1", "x"], timeoutSeconds: 5 }),
  ).rejects.toThrow(RemoteExecCommandDeniedError);
  await expect(
    client.execOnMachine({ machineName: "remote1", argv: ["agy-swap", "run", "1"], timeoutSeconds: 5 }),
  ).rejects.toThrow(RemoteExecCommandDeniedError);
  expect(openSpy).not.toHaveBeenCalled();

  const quotaRes = await client.execOnMachine({
    machineName: "remote1",
    argv: ["agy-swap", "list", "--json"],
    timeoutSeconds: 5,
  });
  expect(quotaRes.code).toBe(0);
  expect(openSpy).toHaveBeenCalledTimes(1);
  await client.close();
});

it("allows only the exact claude slash-commands probe argv while blocking other claude calls and forbidden bins", () => {
  const exactProbeArgv = ["claude", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS];
  expect(() => { assertRemoteExecCommandAllowed(exactProbeArgv); }).not.toThrow();

  const deniedArgvs: readonly (readonly string[])[] = [
    ["claude"],
    ["claude", "--print"],
    ["/usr/local/bin/claude", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS],
    [...exactProbeArgv, "--bare"],
    [...exactProbeArgv, "hello"],
    exactProbeArgv.slice(0, -1),
    ["claude", "--verbose", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS.slice(0, -2)],
    ["env", "FOO=1", ...exactProbeArgv],
    ["sudo", "-u", "ai", ...exactProbeArgv],
    ["timeout", "10", ...exactProbeArgv],
    ["agy", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS],
    ["codex", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS],
    ["hc", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS],
  ];
  for (const argv of deniedArgvs) {
    expect(() => { assertRemoteExecCommandAllowed(argv); }, argv.join(" ")).toThrow(
      RemoteExecCommandDeniedError,
    );
  }
});

it("routes local and remote claude slash-commands probes through HerdrClient.execOnMachine", async () => {
  const exactProbeArgv = ["claude", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS];
  const seenCalls: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
  const openSpy = vi.fn(() =>
    makeFakeConnection((method, params) => {
      seenCalls.push({ method, params });
      return fakeHcExecWireResult({ stdout: "{}", ms: 2 });
    }).conn,
  );
  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection: openSpy,
  });

  await expect(
    client.execOnMachine({ machineName: "remote1", argv: [...exactProbeArgv, "--bare"], timeoutSeconds: 5 }),
  ).rejects.toThrow(RemoteExecCommandDeniedError);
  expect(openSpy).not.toHaveBeenCalled();

  const localRes = await client.execOnMachine({
    machineName: "m1",
    onLocalCore: true,
    machineCode: "m1",
    argv: exactProbeArgv,
    cwd: "/work/local",
    timeoutSeconds: 5,
  });
  expect(localRes.code).toBe(0);

  const remoteRes = await client.execOnMachine({
    machineName: "remote1",
    machineCode: "m2",
    argv: exactProbeArgv,
    cwd: "/work/remote",
    timeoutSeconds: 5,
  });
  expect(remoteRes.code).toBe(0);
  expect(seenCalls[0]?.params).not.toHaveProperty("on");
  expect(seenCalls[1]?.params).toMatchObject({ on: "remote1" });
  await client.close();
});

it("opens and closes an isolated dedicated connection for dedicated execOnMachine calls without disturbing shared pool connections", async () => {
  const exactProbeArgv = ["claude", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS];
  const closeSpies: ReturnType<typeof vi.fn>[] = [];
  let connIdx = 0;
  const openSpy = vi.fn(() => {
    const idx = connIdx;
    connIdx += 1;
    const { conn, closeSpy } = makeFakeConnection((method, params) => {
      if (method === "machine.exec" && idx === 1 && params["cwd"] === "/missing") {
        throw new Error("spawn_failed");
      }
      return fakeHcExecWireResult({ stdout: "{}", ms: 1 });
    });
    closeSpies.push(closeSpy);
    return conn;
  });

  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection: openSpy,
  });

  // 1. Open shared connection (idx 0)
  await client.execOnMachine({ machineName: "remote1", machineCode: "m2", argv: ["pwd"], timeoutSeconds: 5 });
  expect(closeSpies[0]).not.toHaveBeenCalled();

  // 2. Failing dedicated call (idx 1) closes only its own connection, not shared conn 0
  await expect(
    client.execOnMachine({
      machineName: "remote1",
      machineCode: "m2",
      dedicated: true,
      argv: exactProbeArgv,
      cwd: "/missing",
      timeoutSeconds: 5,
    }),
  ).rejects.toThrow("spawn_failed");
  expect(closeSpies[1]).toHaveBeenCalledTimes(1);
  expect(closeSpies[0]).not.toHaveBeenCalled();

  // 3. Successful dedicated call (idx 2) opens and closes its own connection, still keeping shared conn 0 open
  const okProbe = await client.execOnMachine({
    machineName: "remote1",
    machineCode: "m2",
    dedicated: true,
    argv: exactProbeArgv,
    cwd: "/ok",
    timeoutSeconds: 5,
  });
  expect(okProbe.code).toBe(0);
  expect(closeSpies[2]).toHaveBeenCalledTimes(1);
  expect(closeSpies[0]).not.toHaveBeenCalled();

  // 4. Shared connection 0 is still reused for subsequent non-dedicated exec
  await client.execOnMachine({ machineName: "remote1", machineCode: "m2", argv: ["pwd"], timeoutSeconds: 5 });
  expect(openSpy).toHaveBeenCalledTimes(3);

  await client.close();
  expect(closeSpies[0]).toHaveBeenCalledTimes(1);
});

it("sends text verbatim when source is owner and wraps product text by default", async () => {
  const sentParams: Record<string, unknown>[] = [];
  const dispatch = createHerdrDispatch({
    bin: "fake-hc",
    logger: createNoopLogger(),
    openConnection(): HerdrConnection {
      return makeFakeConnection((method, params) => {
        expect(method).toBe("terminal.send");
        sentParams.push(params);
        return { started: true, status: "working", turn: 1 };
      }).conn;
    },
  });

  await dispatch.sendToTerminal({ terminal: "t1", text: "raw owner <hc> text", source: "owner" });
  await dispatch.sendToTerminal({ terminal: "t1", text: "product text" });

  expect(sentParams[0]?.["text"]).toBe("raw owner <hc> text");
  expect(sentParams[1]?.["text"]).toBe('<hc from="orca-board">product text</hc>');
});

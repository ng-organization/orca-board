import { rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { expect, it } from "vitest";
import { z } from "zod";
import { writeFakeHcRelay } from "../testing/fake-herdr-protocol.ts";
import { startFakeHerdrServer, type FakeHerdrMachineSpec } from "../testing/fake-herdr-server.ts";
import { createHerdrClient } from "./herdr-client.ts";
import {
  HerdrDispatchDeniedError,
  openHerdrConnection,
  openHerdrDispatchConnection,
} from "./herdr-connection.ts";
import { HerdrSendResultSchema, type HerdrSnapshotPayload } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

const REMOTE_MACHINE: FakeHerdrMachineSpec = { name: "remote1", id: "m-id-1", session: "s1", state: "connected" };
const EXEC_RESULT = {
  code: 0,
  signal: null,
  stdout: Buffer.from("ok").toString("base64"),
  stderr: "",
  truncated: false,
  timed_out: false,
  ms: 5,
};

interface Signal {
  readonly promise: Promise<void>;
  trigger(): void;
}

function createSignal(): Signal {
  let resolveFn: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    trigger(): void {
      resolveFn?.();
    },
  };
}

interface EventsInjectProxy {
  readonly hcBin: string;
  readonly waitForFirstSubscriber: Promise<void>;
  injectMissed(seq: number): void;
  crashFirstSubscriber(): void;
  close(): Promise<void>;
}

function listenProxy(server: Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        server.close();
        reject(new Error("Events proxy did not bind to an IPv4 port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function wireProxyPair(
  client: Socket,
  upstream: Socket,
  sockets: Set<Socket>,
  onFirstSubscriber: (socket: Socket) => void,
): void {
  sockets.add(client);
  sockets.add(upstream);
  let clientBuf = "";
  const drop = (): void => {
    client.destroy();
    upstream.destroy();
  };
  client.on("data", (chunk: Buffer) => {
    clientBuf += chunk.toString("utf8");
    if (clientBuf.includes('"events.subscribe"')) onFirstSubscriber(client);
    upstream.write(chunk);
  });
  upstream.on("data", (chunk: Buffer) => { client.write(chunk); });
  client.on("error", drop);
  upstream.on("error", drop);
  client.on("close", () => { sockets.delete(client); upstream.destroy(); });
  upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
}

async function startEventsInjectProxy(upstreamPort: number): Promise<EventsInjectProxy> {
  const sockets = new Set<Socket>();
  const firstSub = createSignal();
  let firstSubSocket: Socket | null = null;
  const server: Server = createServer((client) => {
    wireProxyPair(client, connect({ host: "127.0.0.1", port: upstreamPort }), sockets, (sub) => {
      if (firstSubSocket !== null) return;
      firstSubSocket = sub;
      firstSub.trigger();
    });
  });
  const relay = writeFakeHcRelay(await listenProxy(server));
  return {
    hcBin: relay.bin,
    waitForFirstSubscriber: firstSub.promise,
    injectMissed(seq: number): void {
      if (firstSubSocket === null) throw new Error("No events subscriber connected");
      firstSubSocket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "missed", params: { seq, terminals: [] } })}\n`);
    },
    crashFirstSubscriber(): void {
      if (firstSubSocket === null) throw new Error("No events subscriber connected");
      firstSubSocket.destroy();
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
      rmSync(relay.dir, { recursive: true, force: true });
    },
  };
}

async function startSlowExecFixture() {
  let subCount = 0;
  const execStarted = createSignal();
  const releaseExec = createSignal();
  const fakeHerdr = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    machines: [REMOTE_MACHINE],
    handlers: {
      "events.subscribe": () => {
        subCount += 1;
        return { seq: subCount, terminals: [] };
      },
      "machine.exec": async (params) => {
        const argv = typeof params === "object" && params !== null && "argv" in params && Array.isArray(params.argv)
          ? params.argv
          : [];
        if (argv.includes("slow")) {
          execStarted.trigger();
          await releaseExec.promise;
        }
        return EXEC_RESULT;
      },
    },
  });
  const proxy = await startEventsInjectProxy(fakeHerdr.port);
  return { fakeHerdr, proxy, execStarted, releaseExec };
}

it("isolates slow remote machine.exec from main RPC channel and reconnects with snapshot alignment", async () => {
  const { fakeHerdr, proxy, execStarted, releaseExec } = await startSlowExecFixture();
  const snapshots: HerdrSnapshotPayload[] = [];
  const initialSignal = createSignal();
  const missedSignal = createSignal();
  const reconnectedSignal = createSignal();
  const client = createHerdrClient({
    bin: proxy.hcBin,
    reconnectInitialMs: 20,
    reconnectMaxMs: 100,
    heartbeatTimeoutMs: 10000,
    logger: createNoopLogger(),
  });

  try {
    await client.start({
      onSnapshot(snapshot) {
        snapshots.push(snapshot);
        if (snapshot.source === "initial") initialSignal.trigger();
        if (snapshot.source === "missed") missedSignal.trigger();
        if (snapshot.source === "reconnect") reconnectedSignal.trigger();
      },
      onEvent() {
        // no-op
      },
    });

    await proxy.waitForFirstSubscriber;
    await initialSignal.promise;
    proxy.injectMissed(2);
    await missedSignal.promise;
    proxy.crashFirstSubscriber();
    await reconnectedSignal.promise;
    expect(snapshots.map((s) => s.source)).toEqual(["initial", "missed", "reconnect"]);

    // Slow remote exec on dedicated connection must NOT block main RPC channel (#66)
    let slowFinished = false;
    const slowExec = client
      .execOnMachine({ machineName: "remote1", argv: ["git", "slow"], timeoutSeconds: 3 })
      .then((res) => {
        slowFinished = true;
        return res;
      });

    await execStarted.promise;
    const listRes = await client.listTerminals(true);
    const mainRpcFinishedFirst = !slowFinished;
    releaseExec.trigger();
    const execRes = await slowExec;

    expect(listRes.machines).toHaveLength(1);
    expect(mainRpcFinishedFirst).toBe(true);
    expect(execRes.stdout.toString("utf8")).toBe("ok");
  } finally {
    releaseExec.trigger();
    await client.close();
    await proxy.close();
    await fakeHerdr.close();
  }
});

it("denies terminal.send/run/keys on default openHerdrConnection and allows them on openHerdrDispatchConnection", async () => {
  const fakeHerdr = await startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    machines: [REMOTE_MACHINE],
    handlers: {
      "terminal.send": () => ({ started: true, status: "working", turn: 1 }),
    },
  });
  const logger = createNoopLogger();
  const defaultConn = openHerdrConnection({ bin: fakeHerdr.hcBin, label: "default-rpc", logger });
  const dispatchConn = openHerdrDispatchConnection({ bin: fakeHerdr.hcBin, label: "dispatch", logger });
  try {
    await expect(
      defaultConn.call("terminal.send", { terminal: "t1", text: "hi" }, HerdrSendResultSchema, 2000),
    ).rejects.toThrow(HerdrDispatchDeniedError);
    await expect(
      defaultConn.call("terminal.run", { argv: ["claude"] }, z.unknown(), 2000),
    ).rejects.toThrow(HerdrDispatchDeniedError);
    await expect(
      defaultConn.call("terminal.keys", { terminal: "t1", keys: ["Enter"] }, z.unknown(), 2000),
    ).rejects.toThrow(HerdrDispatchDeniedError);

    const sent = await dispatchConn.call(
      "terminal.send",
      { terminal: "t1", text: "hi" },
      HerdrSendResultSchema,
      2000,
    );
    expect(sent).toEqual({ started: true, status: "working", turn: 1 });
  } finally {
    await Promise.all([defaultConn.close(), dispatchConn.close()]);
    await fakeHerdr.close();
  }
});

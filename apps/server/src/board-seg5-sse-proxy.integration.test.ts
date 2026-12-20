import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startSseDropProxy, withQuestionsListGate, type SseDropProxy } from "./board-seg5-sse-proxy.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

async function startTestUpstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(async () => { await new Promise<void>((resolve) => { server.close(() => { resolve(); }); }); });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("failed to bind upstream");
  return `http://127.0.0.1:${String(addr.port)}`;
}

async function sendRequest(baseUrl: string, method: string, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = httpRequest({ hostname: url.hostname, port: url.port, method, path: url.pathname }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => { chunks.push(c); });
      res.on("end", () => { resolve(Buffer.concat(chunks).toString("utf8")); });
    });
    req.once("error", reject);
    req.end();
  });
}

function registerProxyCleanup(proxy: SseDropProxy): void {
  cleanups.push(() => proxy.close());
}

it("drains pre-existing in-flight GET /api/questions before gate.drained resolves and holds subsequent ones", async () => {
  const events: string[] = [];
  const firstArrived = Promise.withResolvers<undefined>();
  const releaseFirst = Promise.withResolvers<undefined>();
  let getCount = 0;

  const upstream = await startTestUpstream((req, res) => {
    if (req.method === "GET" && req.url === "/api/questions") {
      getCount += 1;
      const id = getCount;
      events.push(`upstream:get:${String(id)}`);
      if (id === 1) {
        firstArrived.resolve(undefined);
        void releaseFirst.promise.then(
          () => { res.writeHead(200, { "content-type": "text/plain" }); res.end("first"); },
          (err: unknown) => { res.destroy(err instanceof Error ? err : new Error(String(err))); },
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`get-${String(id)}`);
      return;
    }
    events.push(`upstream:${req.method ?? "?"}:${req.url ?? "/"}`);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("other");
  });

  const proxy = await startSseDropProxy(upstream);
  registerProxyCleanup(proxy);
  const firstPromise = sendRequest(proxy.baseUrl, "GET", "/api/questions");
  try {
    await firstArrived.promise;
    const gate = proxy.gateRequests("GET", "/api/questions");
    let drainedResolved = false;
    const drainedPromise = gate.drained.then(() => { drainedResolved = true; });
    try {
      const secondPromise = sendRequest(proxy.baseUrl, "GET", "/api/questions");
      const postRes = await sendRequest(proxy.baseUrl, "POST", "/api/questions");
      expect(postRes).toBe("other");
      expect(drainedResolved).toBe(false);
      expect(getCount).toBe(1);
      releaseFirst.resolve(undefined);
      expect(await firstPromise).toBe("first");
      await drainedPromise;
      expect(drainedResolved).toBe(true);
      expect(getCount).toBe(1);
      gate.release();
      expect(await secondPromise).toBe("get-2");
      expect(await sendRequest(proxy.baseUrl, "GET", "/api/questions")).toBe("get-3");
      expect(events).toContain("upstream:POST:/api/questions");
    } finally {
      gate.release();
    }
  } finally {
    releaseFirst.resolve(undefined);
    await firstPromise;
  }
});

interface RaceRig {
  readonly proxy: SseDropProxy;
  readonly clientQuestions: { value: string[] };
  readonly seg1Arrived: Promise<undefined>;
  readonly releaseSeg1: () => void;
  readonly seg1Done: Promise<void>;
  readonly cancel: () => void;
  readonly click: () => void;
}

async function createWithdrawnRaceRig(): Promise<RaceRig> {
  let cancelled = false;
  const seg1Arrived = Promise.withResolvers<undefined>();
  const releaseSeg1 = Promise.withResolvers<undefined>();
  let getCount = 0;

  const upstream = await startTestUpstream((req, res) => {
    if (req.method === "GET" && req.url === "/api/questions") {
      getCount += 1;
      const reply = (): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(cancelled ? [] : ["withdrawn"]));
      };
      if (getCount === 1) {
        seg1Arrived.resolve(undefined);
        void releaseSeg1.promise.then(reply, (err: unknown) => {
          res.destroy(err instanceof Error ? err : new Error(String(err)));
        });
        return;
      }
      reply();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const proxy = await startSseDropProxy(upstream);
  registerProxyCleanup(proxy);
  const clientQuestions = { value: ["withdrawn"] };
  const seg1Done = sendRequest(proxy.baseUrl, "GET", "/api/questions").then((body) => {
    clientQuestions.value = parseJson(body, z.array(z.string()));
  });
  cleanups.push(async () => { releaseSeg1.resolve(undefined); await seg1Done; });

  return {
    proxy,
    clientQuestions,
    seg1Arrived: seg1Arrived.promise,
    releaseSeg1: () => { releaseSeg1.resolve(undefined); },
    seg1Done,
    cancel: () => { cancelled = true; },
    click: () => {
      if (!clientQuestions.value.includes("withdrawn")) {
        throw new Error("withdrawn button missing before click");
      }
    },
  };
}

it("fails when seg2 cancels without draining seg1 in-flight GET /api/questions (old page.route race)", async () => {
  const rig = await createWithdrawnRaceRig();
  await rig.seg1Arrived;

  // Old seg2 behavior: only holds new GET requests entering after cancel; seg1 #1 bypasses it.
  rig.cancel();
  rig.releaseSeg1();
  await rig.seg1Done;

  expect(() => { rig.click(); }).toThrow("withdrawn button missing before click");
});

it("passes when seg2 uses withQuestionsListGate to drain seg1 in-flight GET /api/questions before cancel", async () => {
  const rig = await createWithdrawnRaceRig();
  await rig.seg1Arrived;

  let cancelCalled = false;
  let heldSeg2Promise: Promise<string> | null = null;
  const runPromise = withQuestionsListGate(rig.proxy, async (releaseGate) => {
    cancelCalled = true;
    rig.cancel();
    heldSeg2Promise = sendRequest(rig.proxy.baseUrl, "GET", "/api/questions");
    await rig.seg1Done;
    rig.click();
    releaseGate();
    return heldSeg2Promise;
  });

  await Promise.resolve();
  expect(cancelCalled).toBe(false);
  rig.releaseSeg1();

  expect(await runPromise).toBe("[]");
  expect(rig.clientQuestions.value).toEqual(["withdrawn"]);
});

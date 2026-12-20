import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { startSseDropProxy, type SseDropProxy } from "./board-seg5-sse-proxy.ts";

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
          () => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("first");
          },
          (err: unknown) => {
            res.destroy(err instanceof Error ? err : new Error(String(err)));
          },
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
  await firstArrived.promise;

  const gate = proxy.gateRequests("GET", "/api/questions");
  let drainedResolved = false;
  const drainedPromise = gate.drained.then(() => { drainedResolved = true; });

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
});

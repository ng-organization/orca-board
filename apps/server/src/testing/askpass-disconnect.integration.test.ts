// 密码请求后台：任一端断开就作废；close() 收干净，不拖住进程退出。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import {
  askpassSocketPath, cleanupAskpass, connectWire, deniedEvents, errorEvents, isWiped, makeStateDir, notPending, outcomeEvent, startAskpass,
} from "./askpass-test-fixture.ts";

const passwordBytes = (): Buffer => Buffer.from("假密码-Pa ss$1", "utf8");

afterEach(cleanupAskpass);

it("标准 5：发起端断开，请求立即作废，取密码端收到 cancelled，迟到的批准被拒并清零，会话也没了", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  initiator.socket.destroy();
  expect(await askpass.client.drain()).toEqual(deniedEvents("cancelled"));
  expect((await env.service.listPending()).requests).toEqual([]);
  const late = passwordBytes();
  expect(await env.service.approve(askpass.requestId, late)).toEqual(notPending("cancelled"));
  expect(isWiped(late)).toBe(true);
  expect(await (await env.sendClaim(sessionToken)).drain()).toEqual(errorEvents("UNKNOWN_SESSION"));
});

it("标准 5：取密码端断开，请求立即作废，发起端收到 cancelled，迟到的批准被拒并清零，会话还能再要密码", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  askpass.client.socket.destroy();
  expect(await initiator.next()).toEqual(outcomeEvent(askpass.requestId, "cancelled"));
  expect((await env.service.listPending()).requests).toEqual([]);
  const late = passwordBytes();
  expect(await env.service.approve(askpass.requestId, late)).toEqual(notPending("cancelled"));
  expect(isWiped(late)).toBe(true);
  const again = await env.claim(sessionToken);
  expect((await env.service.listPending()).requests).toMatchObject([{ requestId: again.requestId, attempt: 2 }]);
});

it("标准 2、5：取密码端刚断开就批准，不管赶没赶上，密码都清零、请求都了结", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  askpass.client.socket.destroy();
  const password = passwordBytes();
  await env.service.approve(askpass.requestId, password);
  expect(isWiped(password)).toBe(true);
  expect(await initiator.control()).toMatchObject({ type: "outcome", requestId: askpass.requestId });
  expect((await env.service.listPending()).requests).toEqual([]);
});

it("标准 11：关掉套接字服务端，挂着的请求全作废、所有连接断开、套接字文件删掉", async () => {
  const env = await startAskpass();
  const sessions = [await env.open(), await env.open()];
  const claims = [await env.claim(sessions[0]?.sessionToken ?? ""), await env.claim(sessions[1]?.sessionToken ?? "")];
  const idle = await env.connect();
  await env.closeServer();
  for (const client of [...sessions, ...claims].map((peer) => peer.client).concat(idle)) {
    expect((await client.drain()).filter((event) => "password" in event)).toEqual([]);
  }
  expect((await env.service.listPending()).requests).toEqual([]);
  for (const { requestId } of claims) {
    const late = passwordBytes();
    expect(await env.service.approve(requestId, late)).toMatchObject({ ok: false, code: "ASKPASS_REQUEST_NOT_PENDING" });
    expect(isWiped(late)).toBe(true);
  }
  expect(existsSync(env.socketPath)).toBe(false);
});

it("标准 11：只关服务，挂着的请求也全作废，取密码端被断开、收不到密码", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  await env.service.close();
  expect(await askpass.client.drain()).toEqual(deniedEvents("cancelled"));
  expect((await env.service.listPending()).requests).toEqual([]);
});

it("标准 11：有批准过的、有还挂着的请求时关掉，进程自己退出，不被 60 秒的定时器拖住", async () => {
  const moduleUrl = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    import { ${connectWire.name}, controlFrame } from ${moduleUrl("./askpass-test-fixture.ts")};
    import { createNoopLogger } from ${moduleUrl("../adapters/logger.ts")};
    import { createAskpassService } from ${moduleUrl("../service/askpass-service.ts")};
    import { startAskpassSocketServer } from ${moduleUrl("../adapters/askpass-socket-server.ts")};
    const logger = createNoopLogger();
    const socketPath = ${JSON.stringify(askpassSocketPath(makeStateDir()))};
    const service = createAskpassService({ ttlMs: 60_000, logger });
    const server = await startAskpassSocketServer({ socketPath, service, logger });
    const ask = async (message) => {
      const client = await ${connectWire.name}(socketPath);
      client.socket.write(controlFrame({ v: 1, ...message }));
      return client.control();
    };
    const claim = async () => {
      const { sessionToken } = await ask({ type: "open", program: "sudo", argv: ["true"], cwd: "/work", reason: "demo", terminalId: null });
      return (await ask({ type: "claim", sessionToken, prompt: "Password:" })).requestId;
    };
    const approved = await service.approve(await claim(), Buffer.from("fake-password"));
    await claim();
    const waiting = service.listPending().requests.length;
    await server.close();
    await service.close();
    process.stdout.write(JSON.stringify({ approved, waiting }));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"], timeout: 4_000 });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  const exit = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { resolve({ code, signal, stdout }); });
  });
  expect(exit).toEqual({ code: 0, signal: null, stdout: JSON.stringify({ approved: { ok: true }, waiting: 1 }) });
});

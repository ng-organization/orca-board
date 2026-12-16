// 验收测试：#624 验收标准第 1 条（HTTP 鉴权与单维度校验）、第 2 条、第 3 条与第 4 条（FakeHerdrCore）。
// 只测外面看得到的行为：HTTP 响应、SSE 事件与假 herdr-core 记录的终端尺寸及附着状态。
import { connect, type Socket } from "node:net";
import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  RemoteRepoProjectIdSchema,
  parseJson,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  HERDR_FRAME_DATA,
  HerdrFramedParser,
  encodeHerdrFrame,
} from "./adapters/herdr-framed-protocol.ts";
import {
  ResizableScreenClient,
  buildStreamUrl,
  postResizeScreen,
} from "./terminal-screen-resize-test-fixture.ts";
import {
  ownerHeaders,
  waitUntil,
  withScreenStreamEnv,
} from "./terminal-screen-stream-test-fixture.ts";

const TERMINAL_A = { address: "t3", name: "screen-113x37", cols: 113, rows: 37 } as const;
const TERMINAL_B = { address: "t4", name: "screen-90x25", cols: 90, rows: 25 } as const;
const TERMINAL_A_ID = "m1:t3";
const TERMINAL_B_ID = "m1:t4";

const ErrorBodySchema = z.object({ code: z.string() });
const ResizeBodySchema = z.object({ cols: z.number().int(), rows: z.number().int() });

async function connectFakeDesktopViewer(
  port: number,
  terminal: string,
  cols: number,
  rows: number,
): Promise<{ readonly close: () => void }> {
  const socket: Socket = connect(port, "127.0.0.1");
  let ready = false;
  const listeners = new Set<() => void>();
  const notify = (): void => { for (const fn of [...listeners]) fn(); };
  const parser = new HerdrFramedParser({
    onHelloLine: () => {
      const rpc = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "terminal.attach",
        params: { terminal, cols, rows, observe: false, resize_notifications: true },
      });
      socket.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(rpc, "utf8")));
    },
    onFrame: (frame) => {
      if (frame.channel === 0 && frame.kind === HERDR_FRAME_DATA) {
        ready = true;
        notify();
      }
    },
    onProtocolError: () => undefined,
  });
  socket.on("data", (chunk: Buffer) => { parser.push(chunk); });
  socket.write('{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n');
  await waitUntil(
    { onChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; } },
    () => ready,
    2000,
    "desktop viewer attach",
  );
  return { close: () => { socket.destroy(); } };
}

it("第 1 条：非交办人凭证调 resizeScreen 返回 403，watchScreen 只传 cols 或只传 rows 返回 400 INVALID_INPUT", async () => {
  await withScreenStreamEnv([TERMINAL_A], async ({ server }) => {
    const roleToken = server.authService.issueCredential({
      kind: "role",
      role: "liaison",
      machineCode: LOCAL_MACHINE_CODE,
      projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"),
      workGroupId: null,
      issueNumber: null,
    }).token;
    const agentToken = server.authService.issueCredential({
      kind: "standalone_agent",
      machineCode: LOCAL_MACHINE_CODE,
      agentId: AgentIdSchema.parse(TERMINAL_A_ID),
    }).token;

    for (const token of [roleToken, agentToken]) {
      const denied = await postResizeScreen(server.baseUrl, token, TERMINAL_A_ID, {
        streamId: "stream-1",
        cols: 64,
        rows: 28,
      });
      expect(denied.status).toBe(403);
    }

    for (const dims of [{ cols: 42 }, { rows: 30 }]) {
      const res = await fetch(buildStreamUrl(server.baseUrl, TERMINAL_A_ID, dims), {
        headers: ownerHeaders(server.ownerToken),
      });
      expect(res.status).toBe(400);
      const parsed = ErrorBodySchema.parse(parseJson(await res.text(), z.unknown()));
      expect(parsed.code).toBe("INVALID_INPUT");
    }
  });
});

it("第 2 条：watchScreen 传 cols/rows 正常接上改大小并返回 streamId，不传时保持 observe 且不改尺寸", async () => {
  await withScreenStreamEnv([TERMINAL_A], async ({ core, server }) => {
    const compatClient = new ResizableScreenClient(server.baseUrl, server.ownerToken, TERMINAL_A_ID);
    const compatInit = await compatClient.waitForInit(2000);
    expect(compatInit.payload["cols"]).toBe(113);
    expect(compatInit.payload["rows"]).toBe(37);
    expect(compatInit.payload["streamId"]).toBeUndefined();
    expect(core.size(TERMINAL_A.address)).toEqual({ cols: 113, rows: 37 });
    compatClient.close();

    const sizedClient = new ResizableScreenClient(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
      cols: 42,
      rows: 30,
    });
    const sizedInit = await sizedClient.waitForInit(2000);
    expect(sizedClient.status).toBe(200);
    expect(sizedInit.payload["cols"]).toBe(42);
    expect(sizedInit.payload["rows"]).toBe(30);
    expect(typeof sizedInit.payload["streamId"]).toBe("string");
    expect(String(sizedInit.payload["streamId"]).length).toBeGreaterThan(0);
    expect(core.size(TERMINAL_A.address)).toEqual({ cols: 42, rows: 30 });
    sizedClient.close();
  });
});

it("第 3 条：持有效 streamId 调 resizeScreen 实时改大小为 64×28 并推送 resize 事件，无效/已关闭/跨终端返回 404 TERMINAL_NOT_FOUND", async () => {
  await withScreenStreamEnv([TERMINAL_A, TERMINAL_B], async ({ core, server }) => {
    const client = new ResizableScreenClient(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
      cols: 42,
      rows: 30,
    });
    const init = await client.waitForInit(2000);
    const streamId = typeof init.payload["streamId"] === "string" ? init.payload["streamId"] : "";
    expect(streamId.length).toBeGreaterThan(0);

    const from = client.events.length;
    const resized = await postResizeScreen(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
      streamId,
      cols: 64,
      rows: 28,
    });
    expect(resized.status).toBe(200);
    expect(ResizeBodySchema.parse(resized.raw)).toEqual({ cols: 64, rows: 28 });
    expect(core.size(TERMINAL_A.address)).toEqual({ cols: 64, rows: 28 });
    await client.waitFor(
      () => client.events.slice(from).some(
        (e) => e.name === "resize" && e.payload["cols"] === 64 && e.payload["rows"] === 28,
      ),
      2000,
      "resize 64x28",
    );

    const crossTerminal = await postResizeScreen(server.baseUrl, server.ownerToken, TERMINAL_B_ID, {
      streamId,
      cols: 60,
      rows: 25,
    });
    expect(crossTerminal.status).toBe(404);
    expect(ErrorBodySchema.parse(crossTerminal.raw).code).toBe("TERMINAL_NOT_FOUND");

    const unknownStream = await postResizeScreen(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
      streamId: "missing-stream-id",
      cols: 60,
      rows: 25,
    });
    expect(unknownStream.status).toBe(404);
    expect(ErrorBodySchema.parse(unknownStream.raw).code).toBe("TERMINAL_NOT_FOUND");

    client.close();
    await waitUntil(
      core,
      () => core.attaches(TERMINAL_A.address).every((a) => a.closedBy !== null),
      2000,
      "attach closed after stream close",
    );

    const closedStream = await postResizeScreen(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
      streamId,
      cols: 70,
      rows: 24,
    });
    expect(closedStream.status).toBe(404);
    expect(ErrorBodySchema.parse(closedStream.raw).code).toBe("TERMINAL_NOT_FOUND");
  });
});

it("第 4 条（FakeHerdrCore）：多屏后打开说了算，关第 2 屏还原第 1 屏，异常断连第 1 屏还原回桌面观看方 148×40", async () => {
  await withScreenStreamEnv([TERMINAL_A], async ({ core, server }) => {
    const desktop = await connectFakeDesktopViewer(core.port, TERMINAL_A.address, 148, 40);
    try {
      expect(core.size(TERMINAL_A.address)).toEqual({ cols: 148, rows: 40 });

      const screen1 = new ResizableScreenClient(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
        cols: 42,
        rows: 30,
      });
      await screen1.waitForInit(2000);
      expect(core.size(TERMINAL_A.address)).toEqual({ cols: 42, rows: 30 });

      const screen2 = new ResizableScreenClient(server.baseUrl, server.ownerToken, TERMINAL_A_ID, {
        cols: 55,
        rows: 28,
      });
      await screen2.waitForInit(2000);
      expect(core.size(TERMINAL_A.address)).toEqual({ cols: 55, rows: 28 });

      screen2.close();
      await waitUntil(
        core,
        () => core.size(TERMINAL_A.address).cols === 42 && core.size(TERMINAL_A.address).rows === 30,
        2000,
        "restore to screen1 42x30",
      );

      screen1.destroyTcp();
      await waitUntil(
        core,
        () => core.size(TERMINAL_A.address).cols === 148 && core.size(TERMINAL_A.address).rows === 40,
        2000,
        "restore to desktop viewer 148x40 after abnormal disconnect",
      );
      expect(core.size(TERMINAL_A.address)).toEqual({ cols: 148, rows: 40 });
    } finally {
      desktop.close();
    }
  });
});

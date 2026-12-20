// #963 第 2 条：单元测试不该连真端口。boot-fallback.test.ts 在 happy-dom 下会去连 localhost:3000
// （happy-dom 默认页面地址），跑一次有 16 处 socket hang up。这里验证程序检查会在 unit 工程里
// 拦下这类连接：连 3000 端口必须被检查明确拒绝，而不是真的发出连接后收到系统报错。
// 注意不用 DEFAULT_SERVER_PORT（47821）：旧的端口检查只拦那一个端口，3000 才是 boot-fallback 踩的端口。
// 本文件属于 unit 工程（不带 .integration. / .e2e.），检查只需要在 unit 工程里生效，
// 不该影响集成、e2e 测试连自己起的服务。
import { get as httpGet, type ClientRequest } from "node:http";
import { Socket } from "node:net";
import { expect, it } from "vitest";

const REAL_PORT = 3000;
const SYSTEM_CONNECT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

type ConnectOutcome =
  | { readonly kind: "error"; readonly err: unknown }
  | { readonly kind: "connected" };

function firstOutcome(attach: (settle: (outcome: ConnectOutcome) => void) => void): Promise<ConnectOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    attach((outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    });
  });
}

async function connectWithSocket(connect: (socket: Socket) => void): Promise<ConnectOutcome> {
  const socket = new Socket();
  try {
    return await firstOutcome((settle) => {
      socket.once("error", (err) => { settle({ kind: "error", err }); });
      socket.once("connect", () => { settle({ kind: "connected" }); });
      connect(socket);
    });
  } finally {
    socket.destroy();
  }
}

async function connectWithHttpGet(): Promise<ConnectOutcome> {
  const holder: { req: ClientRequest | null } = { req: null };
  try {
    return await firstOutcome((settle) => {
      const req = httpGet({ host: "localhost", port: REAL_PORT, path: "/", agent: false });
      holder.req = req;
      req.once("error", (err) => { settle({ kind: "error", err }); });
      req.once("socket", (socket) => {
        socket.once("connect", () => { settle({ kind: "connected" }); });
      });
    });
  } finally {
    holder.req?.destroy();
  }
}

function readField(err: unknown, field: string): unknown {
  return typeof err === "object" && err !== null ? Reflect.get(err, field) : undefined;
}

/** 把连接结果归纳成看得懂的几项：是不是报错、是不是系统层面的连接报错、报错有没有说明端口和拦下。 */
function summarizeOutcome(outcome: ConnectOutcome): {
  readonly kind: ConnectOutcome["kind"];
  readonly code: unknown;
  readonly message: unknown;
  readonly isSystemConnectError: boolean;
  readonly mentionsPort: boolean;
  readonly mentionsRefusal: boolean;
} {
  if (outcome.kind !== "error") {
    return { kind: outcome.kind, code: undefined, message: undefined, isSystemConnectError: false, mentionsPort: false, mentionsRefusal: false };
  }
  const code = readField(outcome.err, "code");
  const message = readField(outcome.err, "message");
  const text = typeof message === "string" ? message : "";
  const isSystemConnectError =
    (typeof code === "string" && (SYSTEM_CONNECT_CODES.has(code) || /^E[A-Z0-9]+$/u.test(code))) ||
    readField(outcome.err, "syscall") !== undefined;
  return {
    kind: "error",
    code,
    message,
    isSystemConnectError,
    mentionsPort: /port|端口/iu.test(text),
    mentionsRefusal: /(?<![a-z])(?:refus|block|reject|isolat|not allowed|forbidden)|拒绝|阻止|拦|隔离|禁止|不许/iu.test(text),
  };
}

const REFUSED_BY_GUARD = {
  kind: "error",
  isSystemConnectError: false,
  mentionsPort: true,
  mentionsRefusal: true,
} as const;

it("#963 第 2 条：unit 测试里用 Socket 连 127.0.0.1:3000 会被测试隔离检查明确拒绝，不发出真实连接", async () => {
  const outcome = await connectWithSocket((socket) => { socket.connect(REAL_PORT, "127.0.0.1"); });
  const summary = summarizeOutcome(outcome);
  expect(summary, `连接结果：${JSON.stringify(summary)}`).toMatchObject(REFUSED_BY_GUARD);
});

it("#963 第 2 条：unit 测试里用 Socket 连 localhost:3000 会被测试隔离检查明确拒绝，不发出真实连接", async () => {
  const outcome = await connectWithSocket((socket) => { socket.connect({ host: "localhost", port: REAL_PORT }); });
  const summary = summarizeOutcome(outcome);
  expect(summary, `连接结果：${JSON.stringify(summary)}`).toMatchObject(REFUSED_BY_GUARD);
});

it("#963 第 2 条：unit 测试里经 http 请求 localhost:3000（happy-dom 取资源走的路）也会被测试隔离检查明确拒绝", async () => {
  const outcome = await connectWithHttpGet();
  const summary = summarizeOutcome(outcome);
  expect(summary, `连接结果：${JSON.stringify(summary)}`).toMatchObject(REFUSED_BY_GUARD);
});

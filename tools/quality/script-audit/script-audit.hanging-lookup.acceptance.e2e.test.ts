// #1208 验收打回：负责人留言三「整段最多 30 秒」。查单子的请求一直没回音时，盘点进程也要在 30 秒内自己退出。
// 用本机假代理收下请求、永远不回；不连 GitHub。查单子的超时到了以后，结果已经写完，进程却还被那条连接吊着。
// 不真等那次超时：假代理一收到请求，就通知进程「到点」。程序要的时限报回来核对，加上到点就退，整段在 30 秒内。
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAuditSandbox, markedScript, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = join(REPO_ROOT, "tools/quality/audit-scripts.ts");
const LIMIT_MS = 30_000;
/** 进程不肯自己退出时的兜底，比 e2e 统一的 20 秒短，好让断言来报错；正常一两秒就退了。 */
const STUCK_MS = 15_000;
/** 先于入口加载：查单子的时限报给测试，什么时候到点听测试的；到点后断开跟测试的联系，免得它吊住进程。 */
const EXPIRE_ON_MESSAGE = `AbortSignal.timeout = (ms) => {
  const controller = new AbortController();
  process.once("message", () => {
    process.disconnect();
    controller.abort(new DOMException("timed out", "TimeoutError"));
  });
  process.send(ms);
  return controller.signal;
};
`;

let box: AuditSandbox;
let proxy: Server;
const held: Socket[] = [];
const requests: string[] = [];

beforeEach(async () => {
  box = await createAuditSandbox();
  proxy = createServer((socket) => {
    held.push(socket);
    socket.on("data", (chunk) => requests.push(chunk.toString("latin1")));
    socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
});

afterEach(async () => {
  for (const socket of held.splice(0)) socket.destroy();
  requests.splice(0);
  await new Promise<void>((done) => {
    proxy.close(() => {
      done();
    });
  });
  await box.cleanup();
});

interface WeeklyRun {
  /** 自己退出的，不是兜底强杀的。 */
  readonly exitedByItself: boolean;
  /** 查单子要的时限，毫秒。 */
  readonly lookupLimits: readonly number[];
}

/** 真入口跑每周那次；假代理收到请求的那一刻，让查单子的时限到点。 */
async function runWeekly(env: NodeJS.ProcessEnv): Promise<WeeklyRun> {
  const preload = join(box.root, "expire-on-message.mjs");
  await writeFile(preload, EXPIRE_ON_MESSAGE);
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, ENTRY, "--weekly"], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeout: STUCK_MS,
      killSignal: "SIGKILL",
    });
    const lookupLimits: number[] = [];
    child.on("message", (ms) => {
      lookupLimits.push(Number(ms));
    });
    proxy.once("connection", (socket: Socket) => {
      socket.once("data", () => {
        child.send("到点");
      });
    });
    child.on("error", fail);
    child.on("close", () => {
      done({ exitedByItself: !child.killed, lookupLimits });
    });
  });
}

it("#1208 留言三：查单子的请求一直没回音，每周那次也在 30 秒内退出", async () => {
  await box.write("scripts/marked.sh", markedScript(12, "echo hi"));
  await box.configure('directories = ["~/scripts"]');
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("假代理没有监听到端口");
  const env = {
    PATH: process.env["PATH"],
    ...box.env,
    GITHUB_REPOSITORY: "example/example",
    GITHUB_TOKEN: "fake-token",
    NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: `http://127.0.0.1:${String(address.port)}`,
  };
  const run = await runWeekly(env);
  expect(requests.join(""), "请求要走到假代理，没走到就是连了别处").toContain("CONNECT api.github.com:443");
  expect(run.lookupLimits, "查单子要给时限").toHaveLength(1);
  expect(Math.max(...run.lookupLimits), "查单子的时限自己就超过 30 秒").toBeLessThan(LIMIT_MS);
  expect(run.exitedByItself, "查单子到点以后，进程没有自己退出").toBe(true);
});

// #1208 验收打回：负责人留言三「整段最多 30 秒」。查单子的请求一直没回音时，盘点进程也要在 30 秒内自己退出。
// 用本机假代理收下请求、永远不回；不连 GitHub。查单子的 15 秒超时到了以后，结果已经写完，进程却还被那条连接吊着。
import { spawn } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAuditSandbox, markedScript, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = join(REPO_ROOT, "tools/quality/audit-scripts.ts");
const LIMIT_MS = 30_000;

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
  await new Promise<void>((done) => proxy.close(() => done()));
  await box.cleanup();
});

/** 返回进程是不是在时限内自己退出的；到点还活着就强杀。 */
function exitsWithinLimit(env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [ENTRY, "--weekly"], { cwd: REPO_ROOT, env, stdio: "ignore" });
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, LIMIT_MS);
    child.on("error", fail);
    child.on("close", () => {
      clearTimeout(timer);
      done(!killed);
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
  const exited = await exitsWithinLimit(env);
  expect(requests.join(""), "请求要走到假代理，没走到就是连了别处").toContain("CONNECT api.github.com:443");
  expect(exited, "30 秒内进程没有自己退出").toBe(true);
}, 45_000);

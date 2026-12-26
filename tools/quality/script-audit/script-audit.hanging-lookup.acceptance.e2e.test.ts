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
const STUCK_MS = 15_000;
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
  readonly exitedByItself: boolean;
  readonly lookupLimits: readonly number[];
}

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

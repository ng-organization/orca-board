// #1776 打回的验收测试（真进程）：前台 serve 刚起来的那一段——还在构建、端口由系统挑、同名的已经在跑。
// 安全：沙箱同 real-verify.acceptance.e2e.test.ts；每个入口自成进程组，收尾只强停本测试自己起的组。
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSandbox, exists, freePort, runEntry, startEntry, type Sandbox } from "./real-verify.acceptance.e2e-helper.ts";
import { printedSessions } from "./real-verify.hc-session.acceptance.e2e-helper.ts";

const ENTRY = resolve(import.meta.dirname, "real-verify.ts");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<Sandbox> {
  const sb = await createSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

/** 沙箱里的后端换成替身：听 ORCA_PORT，照真后端的样子报出端口。 */
async function withStandInServer(sb: Sandbox): Promise<Sandbox> {
  const script = join(sb.root, "stand-in-server.mjs");
  await writeFile(script, `import { createServer } from "node:http";
const server = createServer((_req, res) => res.end("{}"));
server.listen(Number(process.env.ORCA_PORT), "127.0.0.1", () => console.log("listening on http://127.0.0.1:" + server.address().port + "/"));
setTimeout(() => process.exit(0), 60_000);
`, "utf8");
  return { ...sb, env: { ...sb.env, ORCA_SERVER_ENTRY: script } };
}

/** 起前台 serve，等后端听上端口。 */
async function serve(sb: Sandbox, name: string, args: readonly string[] = []): Promise<{ readonly port: number; readonly output: () => string }> {
  const started = await startEntry(sb, ["--instance", name, "serve", ...args]);
  cleanups.push(started.stop);
  if (started.port === null) throw new Error(`serve 没起来：\n${started.output()}`);
  return { port: started.port, output: started.output };
}

function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = connect({ host: "127.0.0.1", port }, () => { probe.destroy(); done(true); });
    probe.once("error", () => { done(false); });
  });
}

it("#1776 1、3 第一次起 serve、看板还在构建时执行 --clean：收得掉入口，之后后端不会再起来", async () => {
  const sb = await sandbox();
  const child = spawn(process.execPath, [ENTRY, "--instance", "early", "serve"], { env: { ...sb.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const closed = new Promise<void>((done) => { child.once("close", () => { done(); }); });
  let log = "";
  child.stdout.on("data", (c: Buffer) => { log += c.toString("utf8"); });
  child.stderr.on("data", (c: Buffer) => { log += c.toString("utf8"); });
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-(child.pid ?? Number.NaN), signal);
    } catch (err: unknown) {
      if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
    }
  };
  cleanups.push(async () => { signalGroup("SIGKILL"); await closed; });
  await vi.waitFor(() => { expect(log).toContain("building board"); }, { timeout: 10_000, interval: 5 });
  // 把入口停在构建中间，空档就固定下来，不靠构建快慢。
  signalGroup("SIGSTOP");
  expect(log).not.toContain("listening on");
  const run = await runEntry(sb, ["--instance", "early", "--clean"]);
  signalGroup("SIGCONT");
  await vi.waitFor(() => { expect(child.exitCode !== null || child.signalCode !== null || log.includes("listening on")).toBe(true); }, { timeout: 8_000, interval: 50 });
  expect({ code: run.code, dir: await exists(join(sb.verifyRoot, "early")), cameUp: log.includes("listening on") }, `${run.stderr}\n${log}`)
    .toEqual({ code: 0, dir: false, cameUp: false });
});

it("#1776 1 serve --port 0（端口由系统挑）跑着时，--clean 一次就收掉它", async () => {
  const sb = await withStandInServer(await sandbox());
  const { port } = await serve(sb, "any-port", ["--port", "0"]);
  const run = await runEntry(sb, ["--instance", "any-port", "--clean"]);
  expect({ code: run.code, answers: await answers(port), dir: await exists(join(sb.verifyRoot, "any-port")) }, `${run.stdout}\n${run.stderr}`)
    .toEqual({ code: 0, answers: false, dir: false });
});

it("#1776 1 同名实例已经在跑时再起 serve：不起第二个，照样报出是哪个会话，原来的不受影响", async () => {
  const sb = await withStandInServer(await sandbox());
  const first = await serve(sb, "twice");
  const again = await runEntry(sb, ["--instance", "twice", "serve"]);
  const output = `${again.stdout}\n${again.stderr}`;
  expect(again.code, output).not.toBe(0);
  expect(printedSessions(output), output).toEqual(printedSessions(first.output()));
  expect(await answers(first.port)).toBe(true);
});

it("#1776 1 端口被不相干的程序占着、serve 起不来以后，这个实例照样能换个端口再起、一次 --clean 收干净", async () => {
  const sb = await withStandInServer(await sandbox());
  const unrelated = createServer((socket) => { socket.destroy(); });
  const taken = await freePort();
  await new Promise<void>((done, fail) => {
    unrelated.once("error", fail);
    unrelated.listen(taken, "127.0.0.1", done);
  });
  cleanups.push(() => new Promise<void>((done) => { unrelated.close(() => { done(); }); }));
  const blocked = await runEntry(sb, ["--instance", "blocked", "serve", "--port", String(taken)]);
  expect(blocked.code, blocked.stderr).not.toBe(0);
  const { port } = await serve(sb, "blocked", ["--port", String(await freePort())]);
  const run = await runEntry(sb, ["--instance", "blocked", "--clean"]);
  expect({ code: run.code, answers: await answers(port), unrelated: await answers(taken) }, `${run.stdout}\n${run.stderr}`)
    .toEqual({ code: 0, answers: false, unrelated: true });
});

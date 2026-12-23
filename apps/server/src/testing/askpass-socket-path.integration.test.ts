// 密码请求后台的套接字文件：权限、上次崩溃留下的怎么换、不该删的不删、路径太长时说清楚。
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { askpassSocketPath, cleanupAskpass, makeStateDir, startAskpass } from "./askpass-test-fixture.ts";

const PATH_LIMIT_BYTES = process.platform === "darwin" ? 103 : 107;
const modeOf = (path: string): number => statSync(path).mode & 0o777;

afterEach(cleanupAskpass);

/** 造一个没人在听的套接字文件：先在别处听，把文件挪过来，再关掉（关的时候只会去删原来那个路径）。 */
async function leaveStaleSocket(path: string): Promise<void> {
  const bindPath = join(dirname(dirname(path)), "b");
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(bindPath, resolve); });
  renameSync(bindPath, path);
  await new Promise((resolve) => { server.close(resolve); });
}

async function startFailure(socketPath: string): Promise<string> {
  try {
    await startAskpass({ socketPath });
  } catch (err: unknown) {
    return err instanceof Error ? err.message : `threw a non-Error value: ${String(err)}`;
  }
  throw new Error("expected startAskpassSocketServer to fail, but it started");
}

/** 总长正好 bytes 个字节的套接字路径，中间那层目录用汉字，字数比字节数少得多。 */
function socketPathOfBytes(stateDir: string, bytes: number): string {
  const spare = bytes - Buffer.byteLength(askpassSocketPath(join(stateDir, "x"))) + 1;
  const name = "长".repeat(Math.floor(spare / 3)) + "a".repeat(spare % 3);
  mkdirSync(join(stateDir, name));
  return askpassSocketPath(join(stateDir, name));
}

it("标准 10：目录 0700、套接字 0600；目录原来就在而且更宽时也收紧", async () => {
  const fresh = await startAskpass();
  expect([modeOf(dirname(fresh.socketPath)), modeOf(fresh.socketPath)]).toEqual([0o700, 0o600]);
  const socketPath = askpassSocketPath(makeStateDir());
  mkdirSync(dirname(socketPath));
  chmodSync(dirname(socketPath), 0o755);
  await startAskpass({ socketPath });
  expect([modeOf(dirname(socketPath)), modeOf(socketPath)]).toEqual([0o700, 0o600]);
});

it("标准 10：上次崩溃留下的套接字文件会被换掉，照常能用", async () => {
  const socketPath = askpassSocketPath(makeStateDir());
  mkdirSync(dirname(socketPath), { mode: 0o700 });
  await leaveStaleSocket(socketPath);
  expect(lstatSync(socketPath).isSocket()).toBe(true);
  const env = await startAskpass({ socketPath });
  const { sessionToken } = await env.open();
  expect((await env.claim(sessionToken)).requestId).not.toBe("");
  expect(modeOf(socketPath)).toBe(0o600);
});

it("标准 10：路径上是普通文件时不删、启动失败并说明", async () => {
  const socketPath = askpassSocketPath(makeStateDir());
  mkdirSync(dirname(socketPath), { mode: 0o700 });
  writeFileSync(socketPath, "别删我");
  const message = await startFailure(socketPath);
  expect(message).toContain(socketPath);
  expect(message).toMatch(/not a (?:unix )?socket|regular file/iu);
  expect(readFileSync(socketPath, "utf8")).toBe("别删我");
});

it("标准 10：路径上是软链接时，哪怕指着一个没人用的套接字也不删、启动失败并说明", async () => {
  const socketPath = askpassSocketPath(makeStateDir());
  mkdirSync(dirname(socketPath), { mode: 0o700 });
  const target = join(dirname(socketPath), "t");
  await leaveStaleSocket(target);
  symlinkSync(target, socketPath);
  const message = await startFailure(socketPath);
  expect(message).toContain(socketPath);
  expect(message).toMatch(/not a (?:unix )?socket|symlink|symbolic link/iu);
  expect(lstatSync(socketPath).isSymbolicLink()).toBe(true);
  expect(lstatSync(target).isSocket()).toBe(true);
});

it("标准 10：路径长度按字节算，正好到系统上限能用；多一个字节就启动失败、写明上限，不截断出别的文件", async () => {
  const stateDir = makeStateDir();
  const longest = socketPathOfBytes(stateDir, PATH_LIMIT_BYTES);
  expect(Buffer.byteLength(longest)).toBe(PATH_LIMIT_BYTES);
  await (await startAskpass({ socketPath: longest })).open();
  const otherDir = makeStateDir();
  const tooLong = socketPathOfBytes(otherDir, PATH_LIMIT_BYTES + 1);
  expect(tooLong.length).toBeLessThan(PATH_LIMIT_BYTES);
  expect(await startFailure(tooLong)).toContain(String(PATH_LIMIT_BYTES));
  const leftovers = readdirSync(otherDir, { recursive: true, encoding: "utf8" }).filter((name) => lstatSync(join(otherDir, name)).isSocket());
  expect(leftovers).toEqual([]);
});

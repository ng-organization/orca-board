import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { registerAskpassCommand } from "./askpass-connection.ts";
import { readAskpassSession } from "./askpass-session.ts";
import { createAskpassWorld, disposeAskpassWorlds } from "./askpass-world.integration-helper.ts";
import { executeSudoCommand } from "./sudo-command.ts";

afterEach(async () => {
  vi.useRealTimers();
  await disposeAskpassWorlds();
});

it("上级目录没有权限进入时，按约定的失败返回，不启动 sudo", async () => {
  const { root } = await createAskpassWorld("假密码");
  const locked = join(root, "locked");
  await mkdir(join(locked, "askpass"), { recursive: true });
  await chmod(locked, 0o000);
  const result = await executeSudoCommand({
    args: ["--reason", "核对权限", "--", "true"], socketPath: join(locked, "askpass", "askpass.sock"), cwd: root,
    sudoPath: join(root, "missing-sudo"),
  }).finally(() => chmod(locked, 0o700));
  expect(result).toMatchObject({ ok: false, failure: { envelope: { error: { params: { reason: "socket_insecure" } } } } });
});

it("后台接了连接却 5 秒不应答时，放弃并断开", async () => {
  const { root } = await createAskpassWorld("假密码");
  const socketPath = join(root, "silent", "askpass.sock");
  await mkdir(join(root, "silent"), { mode: 0o700 });
  const asked = Promise.withResolvers<Socket>();
  const server = createServer((socket) => { socket.once("data", () => { asked.resolve(socket); }); });
  await new Promise<void>((resolve) => { server.listen(socketPath, resolve); });
  await chmod(socketPath, 0o600);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const settled = vi.fn();
  const registering = registerAskpassCommand(
    socketPath, { program: "sudo", argv: ["true"], cwd: root, reason: "核对超时", terminalId: null }, new AbortController().signal,
  );
  const outcome = registering.then(() => null, (err: unknown) => { settled(); return err; });
  const socket = await asked.promise;
  const disconnected = new Promise((resolve) => { socket.once("close", resolve); });

  vi.advanceTimersByTime(4_999);
  await new Promise((resolve) => { setImmediate(resolve); });
  expect(settled).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(await outcome).toMatchObject({ kind: "connection_lost" });
  await disconnected;
  await new Promise((resolve) => { server.close(resolve); });
});

it("会话文件是软链接、或别人能读时拒绝使用", async () => {
  const { root, socketPath } = await createAskpassWorld("假密码");
  const session = { socketPath, sessionToken: "a".repeat(64) };
  const real = join(root, "real.json");
  const linked = join(root, "linked.json");
  const shared = join(root, "shared.json");
  await writeFile(real, JSON.stringify(session), { mode: 0o600 });
  await symlink(real, linked);
  await writeFile(shared, JSON.stringify(session));
  await chmod(shared, 0o644);

  await expect(readAskpassSession(real)).resolves.toEqual(session);
  await expect(readAskpassSession(linked)).rejects.toMatchObject({ kind: "session_missing" });
  await expect(readAskpassSession(shared)).rejects.toMatchObject({ kind: "session_missing" });
});

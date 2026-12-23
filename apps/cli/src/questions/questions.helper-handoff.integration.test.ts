import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { executeAskpassCommand } from "./askpass-command.ts";
import { claimAskpassPassword, registerAskpassCommand } from "./askpass-connection.ts";
import { ASKPASS_PROCESS_PATH, type ProcessConfig } from "./askpass-process.integration-helper.ts";
import { readAskpassSession, withAskpassSessionDir } from "./askpass-session.ts";
import { startFakeAskpassBackend, type FakeAskpassBackend } from "./fake-askpass-backend.integration-helper.ts";
import { executeSudoCommand } from "./sudo-command.ts";

const PASSWORD = "假密码-Pa ss$1";
const REASON = "核对交接出错时的收尾";
const KEY = "/虚拟 目录/id_ed25519";
const SIGN = ["-Y", "sign", "-f", KEY, "-n", "file"];

interface AskpassWorld {
  readonly root: string;
  readonly socketPath: string;
  readonly backend: FakeAskpassBackend;
}

const cleanups: Array<() => Promise<void>> = [];

async function disposeAskpassWorlds(): Promise<void> {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
}

/** A fake backend that approves every claim, for tests that call the functions in this process. */
async function createAskpassWorld(password: string): Promise<AskpassWorld> {
  const root = await realpath(await mkdtemp(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? "/tmp", "oh-")));
  const socketPath = join(root, "askpass", "askpass.sock");
  const backend = await startFakeAskpassBackend({ socketPath, decide: () => ({ kind: "approve", password }) });
  cleanups.push(async () => {
    await backend.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, socketPath, backend };
}

/** The tools point at missing files: an accepted usage registers and then ends in launch_failed. */
async function reasonFor(world: AskpassWorld, command: readonly string[]): Promise<unknown> {
  const result = await executeAskpassCommand({
    args: ["--reason", "解锁本机私钥", "--", ...command], socketPath: world.socketPath, cwd: world.root,
    sshAddPath: join(world.root, "missing-ssh-add"), sshKeygenPath: join(world.root, "missing-ssh-keygen"),
  });
  return result.ok ? "ran" : result.failure.envelope.error.params["reason"];
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await disposeAskpassWorlds();
});

it("sudo 起不来时写明原因，断开登记、删掉临时目录、收走信号监听", async () => {
  const { root, socketPath, backend } = await createAskpassWorld(PASSWORD);
  vi.stubEnv("TMPDIR", root);
  const listeners = process.listenerCount("SIGTERM");
  const result = await executeSudoCommand({
    args: ["--reason", REASON, "--", "true"], socketPath, cwd: root, sudoPath: join(root, "missing-sudo"),
  });

  expect(result).toMatchObject({
    ok: false, failure: { envelope: { error: { params: { reason: "launch_failed", program: "sudo", code: "ENOENT" } } } },
  });
  expect(backend.opens).toHaveLength(1);
  await vi.waitFor(() => { expect(backend.openInitiatorCount()).toBe(0); });
  expect(await readdir(root)).toEqual(["askpass"]);
  expect(process.listenerCount("SIGTERM")).toBe(listeners);
});

it("#1218 验收 10：子进程不理信号时照样立刻断开后台，等它结束后返回 128 加信号编号、删掉目录", async () => {
  const { root, socketPath, backend } = await createAskpassWorld(PASSWORD);
  vi.stubEnv("TMPDIR", root);
  const [sudoPath, started, release] = [join(root, "deaf-sudo"), join(root, "started"), join(root, "release")];
  // Real sudo runs as root, so our signal never reaches it. This one gives up by itself after 3 seconds.
  await writeFile(sudoPath, [
    "#!/bin/sh", "trap '' TERM", `: > '${started}'`, "n=0",
    `while [ "$n" -lt 60 ] && [ ! -e '${release}' ]; do n=$((n + 1)); sleep 0.05; done`, "exit 0", "",
  ].join("\n"));
  await chmod(sudoPath, 0o755);
  const sessionDirs = async (): Promise<number> => (await readdir(root)).filter((name) => name.startsWith("orca-askpass-")).length;
  const running = executeSudoCommand({ args: ["--reason", REASON, "--", "true"], socketPath, cwd: root, sudoPath });
  try {
    await vi.waitFor(() => { expect(existsSync(started)).toBe(true); }, 2_000);
    expect(backend.openInitiatorCount()).toBe(1);
    process.emit("SIGTERM", "SIGTERM");
    await vi.waitFor(() => { expect(backend.openInitiatorCount()).toBe(0); });
    // Still there: the backend was dropped while the child was running, not because it had ended.
    expect(await sessionDirs()).toBe(1);
  } finally {
    await writeFile(release, "");
    await running;
  }
  expect(await running).toEqual({ ok: true, exitCode: 143 });
  expect(await sessionDirs()).toBe(0);
});

it("命令和参数超过线上格式的上限时报太长，不启动 sudo", async () => {
  const { root, socketPath, backend } = await createAskpassWorld(PASSWORD);
  const result = await executeSudoCommand({
    args: ["--reason", REASON, "--", "echo", "x".repeat(256 * 1024)], socketPath, cwd: root, sudoPath: join(root, "missing-sudo"),
  });
  expect(result).toMatchObject({ ok: false, failure: { envelope: { error: { params: { reason: "command_too_long" } } } } });
  expect(backend.connectionCount()).toBe(0);
});

it("读密码的一端已关闭时，辅助程序退出码非 0，并留下原因", async () => {
  const { root, socketPath, backend } = await createAskpassWorld(PASSWORD);
  const configPath = join(root, "config.json");
  const config: ProcessConfig = {
    sandboxDir: root, recordPath: join(root, "events.jsonl"), resultPath: join(root, "result.json"), socketPath, cwd: root,
    locale: "zh-CN", passwordHex: "", prompt: "", uidOffset: 0, stubMode: "normal", command: "sudo", runs: [],
  };
  await writeFile(configPath, JSON.stringify(config));
  const registration = await registerAskpassCommand(
    socketPath, { program: "sudo", argv: ["true"], cwd: root, reason: REASON, terminalId: null }, new AbortController().signal,
  );
  const helperCommand = [process.execPath, ASKPASS_PROCESS_PATH, "helper", configPath, "askpass", "--helper"];
  const session = { socketPath, sessionToken: registration.sessionToken };
  const seen = await withAskpassSessionDir(session, helperCommand, async (dir) => {
    const child = spawn(dir.scriptPath, ["[sudo] password: "], { stdio: ["ignore", "pipe", "inherit"] });
    child.stdout.destroy();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    return { code, failure: await dir.readHelperFailure(), scriptPath: dir.scriptPath };
  });
  registration.close();

  expect(backend.claims).toHaveLength(1);
  expect(seen.code).not.toBe(0);
  expect(seen.failure?.kind).toBe("output_closed");
  expect(existsSync(seen.scriptPath)).toBe(false);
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

it("收密码的读缓冲区用完整块清零，交出去的密码不受影响", async () => {
  const { root, socketPath } = await createAskpassWorld(PASSWORD);
  const registration = await registerAskpassCommand(
    socketPath, { program: "sudo", argv: ["true"], cwd: root, reason: REASON, terminalId: null }, new AbortController().signal,
  );
  const from = vi.spyOn(Buffer, "from");
  const password = await claimAskpassPassword({ socketPath, sessionToken: registration.sessionToken }, "[sudo] password: ");
  const calls: ReadonlyArray<readonly unknown[]> = from.mock.calls;
  // Views on memory passed in by the caller: the read buffer itself and one view per read.
  const views = calls.flatMap(([source]) => (source instanceof ArrayBuffer ? [Buffer.from(source)] : []));
  from.mockRestore();
  registration.close();

  expect(password.toString("utf8")).toBe(PASSWORD);
  expect(views.length).toBeGreaterThan(1);
  expect(views.every((view) => view.every((byte) => byte === 0))).toBe(true);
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

it.each([
  ["不带参数会生成新钥匙", ["ssh-keygen"]],
  ["换口令", ["ssh-keygen", "-p", "-f", KEY]],
  ["先换口令、后打印公钥", ["ssh-keygen", "-y", "-p", "-f", KEY]],
  ["连写", ["ssh-keygen", "-yp", "-f", KEY]],
  ["连写带值", ["ssh-keygen", "-y", `-f${KEY}`]],
  ["签名后面跟换口令", ["ssh-keygen", ...SIGN, "-p", "data"]],
  ["待签文件后面跟换口令", ["ssh-keygen", ...SIGN, "data", "-p"]],
  ["生成新钥匙", ["ssh-keygen", "-t", "ed25519", "-f", KEY]],
  ["命令行带新口令", ["ssh-keygen", "-y", "-f", KEY, "-N", "假口令"]],
  ["命令行带旧口令", ["ssh-keygen", "-y", "-f", KEY, "-P", "假口令"]],
  ["别的 -Y 动作", ["ssh-keygen", "-Y", "verify", "-f", KEY, "-n", "file", "data"]],
  ["签名和打印公钥混用", ["ssh-keygen", ...SIGN, "-y", "data"]],
  ["同一个选项写两次", ["ssh-keygen", "-y", "-f", KEY, "-f", "other"]],
  ["签名缺钥匙", ["ssh-keygen", "-Y", "sign", "-n", "file", "data"]],
  ["签名缺用途名", ["ssh-keygen", "-Y", "sign", "-f", KEY, "data"]],
  ["签名缺待签文件", ["ssh-keygen", ...SIGN]],
  ["打印公钥缺钥匙", ["ssh-keygen", "-y"]],
  ["打印公钥多带文件", ["ssh-keygen", "-y", "-f", KEY, "data"]],
  ["选项的值其实是选项", ["ssh-keygen", "-y", "-f", "-p"]],
  ["选项缺值", ["ssh-add", "-t"]],
  ["用 -- 隔开", ["ssh-keygen", "-y", "-f", KEY, "--"]],
  ["锁住代理", ["ssh-add", "-x"]],
  ["解锁代理", ["ssh-add", "-X"]],
  ["ssh-add 连写", ["ssh-add", "-cx"]],
  ["文件后面再跟选项", ["ssh-add", KEY, "-x"]],
  ["钥匙文件后面再跟允许的选项", ["ssh-add", KEY, "-t", "1h"]],
  ["待签文件后面再跟允许的选项", ["ssh-keygen", "-Y", "sign", "-f", KEY, "data", "-n", "file"]],
  ["从标准输入读钥匙", ["ssh-add", "-"]],
  ["空文件名", ["ssh-add", ""]],
])("只放行解锁私钥的用法，%s 不登记也不启动", async (...[, command]) => {
  const world = await createAskpassWorld("假口令");
  expect(await reasonFor(world, command)).toBe("unsupported_usage");
  expect(world.backend.connectionCount()).toBe(0);
});

it("支持的几种用法照常登记，参数原样，选项之间的先后不限", async () => {
  const world = await createAskpassWorld("假口令");
  const commands = [
    ["ssh-keygen", ...SIGN, "data"],
    ["ssh-keygen", "-O", "hashalg=sha512", "-n", "file", "-O", "print-pubkey", "-f", KEY, "-Y", "sign", "data"],
    ["ssh-keygen", "-y", "-f", KEY], ["ssh-keygen", "-f", KEY, "-y"],
    ["ssh-add"], ["ssh-add", KEY, "other key"], ["ssh-add", "-t", "1h", "-c", "-q", "-v", KEY],
  ];
  const reasons: unknown[] = [];
  for (const command of commands) reasons.push(await reasonFor(world, command));
  expect(reasons).toEqual(commands.map(() => "launch_failed"));
  expect(world.backend.opens.map((open) => open.argv)).toEqual(commands);
});

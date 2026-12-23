import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ASKPASS_PROCESS_PATH, type ProcessConfig } from "./askpass-process.integration-helper.ts";
import { registerAskpassCommand } from "./askpass-connection.ts";
import { withAskpassSessionDir } from "./askpass-session.ts";
import { startFakeAskpassBackend, type FakeAskpassBackend } from "./fake-askpass-backend.integration-helper.ts";
import { executeSudoCommand } from "./sudo-command.ts";

const PASSWORD = "假密码-Pa ss$1";
const REASON = "核对交接出错时的收尾";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function createWorld(): Promise<{ root: string; socketPath: string; backend: FakeAskpassBackend }> {
  const root = await realpath(await mkdtemp(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? "/tmp", "oh-")));
  const socketPath = join(root, "askpass", "askpass.sock");
  const backend = await startFakeAskpassBackend({ socketPath, decide: () => ({ kind: "approve", password: PASSWORD }) });
  cleanups.push(async () => {
    await backend.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, socketPath, backend };
}

it("sudo 起不来时写明原因，断开登记、删掉临时目录、收走信号监听", async () => {
  const { root, socketPath, backend } = await createWorld();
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

it("命令和参数超过线上格式的上限时报太长，不启动 sudo", async () => {
  const { root, socketPath, backend } = await createWorld();
  const result = await executeSudoCommand({
    args: ["--reason", REASON, "--", "echo", "x".repeat(256 * 1024)], socketPath, cwd: root, sudoPath: join(root, "missing-sudo"),
  });
  expect(result).toMatchObject({ ok: false, failure: { envelope: { error: { params: { reason: "command_too_long" } } } } });
  expect(backend.connectionCount()).toBe(0);
});

it("读密码的一端已关闭时，辅助程序退出码非 0，并留下原因", async () => {
  const { root, socketPath, backend } = await createWorld();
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

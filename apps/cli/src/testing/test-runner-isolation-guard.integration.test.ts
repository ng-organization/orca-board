import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SERVER_PORT } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";

const CLI_BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin.ts");
const PREFIX = "orca-216-int-guard-";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), PREFIX));
  cleanups.push(async () => {
    if (dir.startsWith(`${tmpdir()}${sep}${PREFIX}`)) {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

function runCliSubprocess(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly code: number | null; readonly stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env: { ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", fail);
    child.once("close", (code) => { done({ code, stderr }); });
  });
}

function pickIdlePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      server.close(() => { done(port); });
    });
  });
}

async function requireAutoInjectedCliGuard(root: string): Promise<void> {
  const stub = join(root, "noop-server.mjs");
  await writeFile(stub, "process.exit(0);\n", "utf8");
  const probe = await runCliSubprocess(["serve", "--port", String(DEFAULT_SERVER_PORT)], {
    PATH: process.env["PATH"],
    HOME: join(root, "probe-home"),
    ORCA_HOME: join(root, "probe-iso"),
    ORCA_SERVER_ENTRY: stub,
    ORCA_LANG: "en",
  });
  if (probe.code === 0 || !probe.stderr.includes("verify:real")) {
    throw new Error(`自动补给子进程的守门未生效，拒绝往下测：${probe.stderr}`);
  }
}

async function readLogOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return "";
    throw err;
  }
}

async function listDirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    throw err;
  }
}

describe("#216 5 integration 长期测试：子进程从零拼环境（不手动设标记）同样被拦下", () => {
  it("HOME 指回系统账号家目录跑命令工具：读默认配置文件前被拦并写明怎么改", async () => {
    const root = await makeTempRoot();
    await requireAutoInjectedCliGuard(root);
    const port = await pickIdlePort();
    const res = await runCliSubprocess(
      ["agents", "list"],
      {
        PATH: process.env["PATH"],
        HOME: userInfo().homedir,
        ORCA_URL: `http://127.0.0.1:${String(port)}`,
        ORCA_LANG: "en",
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("ORCA_HOME");
    expect(res.stderr).toContain("verify:real");
  });

  it("不设 ORCA_HOME 跑 orca service install（PATH 前放假 systemctl）：被拦且假 systemctl 未被调用", async () => {
    const root = await makeTempRoot();
    const fakeBin = join(root, "fakebin");
    const logFile = join(root, "managers.log");
    await mkdir(fakeBin, { recursive: true });
    for (const name of ["systemctl", "launchctl", "loginctl"]) {
      const target = join(fakeBin, name);
      await writeFile(target, `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> '${logFile}'\nexit 0\n`, { mode: 0o755 });
      await chmod(target, 0o755);
    }
    const port = await pickIdlePort();
    const res = await runCliSubprocess(
      ["service", "install", "--port", String(port), "--timeout-ms", "500"],
      {
        PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "xdg", "config"),
        XDG_DATA_HOME: join(root, "xdg", "data"),
        XDG_STATE_HOME: join(root, "xdg", "state"),
        ORCA_LANG: "en",
      },
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("orca-board");
    expect(res.stderr).toContain("ORCA_HOME");
    expect(res.stderr).toContain("verify:real");
    expect(await readLogOrEmpty(logFile)).toBe("");
    expect(await listDirOrEmpty(join(root, "xdg", "config", "systemd", "user"))).toEqual([]);
  });
});

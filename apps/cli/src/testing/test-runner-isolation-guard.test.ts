import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DEFAULT_SERVER_PORT, ORCA_ISOLATED_RUN_ENV } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_EXIT_CODES, createDefaultCliDeps, runOrcaCli } from "../index.ts";

const PORT_ZERO_HINT = /(?:\bport\b|ORCA_PORT|端口)[\s=:"'`]*0\b|listen\(\s*0\s*\)/iu;
const PREFIX = "orca-216-unit-guard-";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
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

function listenOnOwnerPort(): Promise<string> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", (err) => { done(err.message); });
    server.once("listening", () => { server.close(); done("LISTENING_UNEXPECTEDLY"); });
    server.listen(DEFAULT_SERVER_PORT, "127.0.0.1");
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

async function listDirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    throw err;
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

async function writeFakeManagers(fakeBin: string, logFile: string): Promise<void> {
  await mkdir(fakeBin, { recursive: true });
  for (const name of ["systemctl", "launchctl", "loginctl"]) {
    const target = join(fakeBin, name);
    await writeFile(target, `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> '${logFile}'\nexit 0\n`, { mode: 0o755 });
    await chmod(target, 0o755);
  }
}

describe("#216 5 unit 长期测试：运行器默认环境下（不手动设标记）拦下默认端口与默认服务名", () => {
  it("用默认端口 47821（听端口及命令工具默认连端口）：被拦并写明改用端口 0", async () => {
    expect(process.env[ORCA_ISOLATED_RUN_ENV]?.trim()).toBeTruthy();
    const listenMsg = await listenOnOwnerPort();
    expect(listenMsg).toMatch(PORT_ZERO_HINT);
    expect(listenMsg).not.toContain("EADDRINUSE");

    const stderr: string[] = [];
    const deps = createDefaultCliDeps({
      env: {
        HOME: process.env["HOME"],
        XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"],
        XDG_DATA_HOME: process.env["XDG_DATA_HOME"],
        XDG_STATE_HOME: process.env["XDG_STATE_HOME"],
        PATH: process.env["PATH"],
        ORCA_LANG: "en",
        ORCA_TOKEN: "orcaTestRunnerGuardToken0123456789abcdef",
      },
      writeStdout: () => undefined,
      writeStderr: (text) => { stderr.push(text); },
    });
    const code = await runOrcaCli(["agents", "list"], deps);
    const errText = stderr.join("");
    expect(code).not.toBe(CLI_EXIT_CODES.OK);
    expect(errText).toContain(String(DEFAULT_SERVER_PORT));
    expect(errText).toMatch(PORT_ZERO_HINT);
    expect(errText).toContain("verify:real");
  });

  it("不设 ORCA_HOME 用真适配器跑 orca service install（PATH 前放假 systemctl）：被拦且零调用", async () => {
    expect(process.env[ORCA_ISOLATED_RUN_ENV]?.trim()).toBeTruthy();
    const root = await makeTempRoot();
    const fakeBin = join(root, "fakebin");
    const logFile = join(root, "managers.log");
    await writeFakeManagers(fakeBin, logFile);
    vi.stubEnv("PATH", `${fakeBin}:${process.env["PATH"] ?? ""}`);

    const port = await pickIdlePort();
    const stderr: string[] = [];
    const deps = createDefaultCliDeps({
      env: {
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "xdg", "config"),
        XDG_DATA_HOME: join(root, "xdg", "data"),
        XDG_STATE_HOME: join(root, "xdg", "state"),
        PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
        ORCA_LANG: "en",
      },
      writeStdout: () => undefined,
      writeStderr: (text) => { stderr.push(text); },
    });
    const code = await runOrcaCli(["service", "install", "--port", String(port), "--timeout-ms", "500"], deps);
    const errText = stderr.join("");
    expect(code).not.toBe(CLI_EXIT_CODES.OK);
    expect(errText).toContain("orca-board");
    expect(errText).toContain("ORCA_HOME");
    expect(errText).toContain("verify:real");
    expect(await readLogOrEmpty(logFile)).toBe("");
    expect(await listDirOrEmpty(join(root, "xdg", "config", "systemd", "user"))).toEqual([]);
    expect(await listDirOrEmpty(join(root, "home", "Library", "LaunchAgents"))).toEqual([]);
  });
});

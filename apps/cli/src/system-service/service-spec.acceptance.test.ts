// #194 验收预写：第 3 条。系统服务文件在默认环境下生成的内容（文件位置 + 内容）跟改之前逐字一样。
// 期望值是开工前在主干上用同样的命令和替身平台生成后原样存下的；不碰本机 systemd / launchd。
import { expect, it, vi } from "vitest";
import {
  CLI_EXIT_CODES,
  createDefaultCliDeps,
  runOrcaCli,
  type CommandExecResult,
  type ServicePlatformAdapter,
} from "../index.ts";

const HOME = "/orca-acceptance/home";
const SERVER_ENTRY = "/orca-acceptance/server/index.js";
const OK: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };

const EXPECTED_LINUX_FILES: Readonly<Record<string, string>> = {
  "/orca-acceptance/home/.local/state/orca-board/orca-board.env": [
    'HOME="/orca-acceptance/home"',
    'ORCA_SERVICE_MODE="1"',
    'PATH="/usr/bin:/bin:/orca-acceptance/home/.local/bin:/usr/local/bin:/usr/sbin:/sbin"',
    "",
  ].join("\n"),
  "/orca-acceptance/home/.config/systemd/user/orca-board.service": [
    "[Unit]",
    "Description=orca-board local backend service",
    "After=network.target",
    "StartLimitIntervalSec=60s",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    "EnvironmentFile=/orca-acceptance/home/.local/state/orca-board/orca-board.env",
    'ExecStart="/usr/bin/node" "/orca-acceptance/server/index.js"',
    "Restart=on-failure",
    "RestartSec=2s",
    "KillMode=mixed",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=15s",
    "StandardOutput=null",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n"),
};

const EXPECTED_DARWIN_FILES: Readonly<Record<string, string>> = {
  "/orca-acceptance/home/Library/LaunchAgents/io.orca-board.server.plist": [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>io.orca-board.server</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    "    <string>/opt/homebrew/bin/node</string>",
    "    <string>/orca-acceptance/server/index.js</string>",
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>HOME</key>",
    "    <string>/orca-acceptance/home</string>",
    "    <key>ORCA_SERVICE_MODE</key>",
    "    <string>1</string>",
    "    <key>PATH</key>",
    "    <string>/opt/homebrew/bin:/usr/bin:/bin:/orca-acceptance/home/.local/bin:/usr/local/bin:/usr/sbin:/sbin</string>",
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>2</integer>",
    "  <key>ExitTimeOut</key>",
    "  <integer>15</integer>",
    "  <key>ProcessType</key>",
    "  <string>Interactive</string>",
    "  <key>StandardOutPath</key>",
    "  <string>/dev/null</string>",
    "  <key>StandardErrorPath</key>",
    "  <string>/dev/null</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n"),
};

function answerSystemctl(args: readonly string[], state: { active: boolean }): CommandExecResult {
  const sub = args[1];
  if (sub === "start" || sub === "restart") {
    state.active = true;
    return OK;
  }
  if (sub === "show") {
    const lines = state.active ? "ActiveState=active\nSubState=running\nMainPID=4242" : "ActiveState=inactive\nSubState=dead\nMainPID=0";
    return { ...OK, stdout: `LoadState=loaded\n${lines}\nUnitFileState=enabled\nExecMainStatus=0\n` };
  }
  if (sub === "is-active") return { ...OK, exitCode: state.active ? 0 : 3 };
  return OK;
}

function answerLaunchctl(args: readonly string[], state: { active: boolean }): CommandExecResult {
  const sub = args[0];
  if (sub === "print" && args[1] === "gui/501") return { ...OK, stdout: "domain ok\n" };
  if (sub === "print") return state.active ? { ...OK, stdout: "\tstate = running\n\tpid = 4242\n" } : { ...OK, exitCode: 113, stderr: "not found" };
  if (sub === "bootstrap") state.active = true;
  return OK;
}

function createFakePlatform(platform: "linux" | "darwin"): { readonly files: Map<string, string>; readonly adapter: ServicePlatformAdapter } {
  const files = new Map<string, string>([[SERVER_ENTRY, ""]]);
  const state = { active: false };
  let now = 1_700_000_000_000;
  const adapter: ServicePlatformAdapter = {
    platform,
    execPath: platform === "darwin" ? "/opt/homebrew/bin/node" : "/usr/bin/node",
    getUid: () => 501,
    runCommand: (bin, args) => {
      if (bin === "loginctl") return Promise.resolve({ ...OK, stdout: "Linger=yes\n" });
      return Promise.resolve(platform === "darwin" ? answerLaunchctl(args, state) : answerSystemctl(args, state));
    },
    writeFileAtomic: (filePath, content) => {
      files.set(filePath, content);
      return Promise.resolve();
    },
    readFileIfExists: (filePath) => Promise.resolve(files.get(filePath) ?? null),
    removeFileIfExists: (filePath) => Promise.resolve(files.delete(filePath)),
    fileExists: (filePath) => Promise.resolve(files.has(filePath)),
    fetchImpl: () =>
      state.active
        ? Promise.resolve(new Response(JSON.stringify({ ok: true, pid: 4242, contractVersion: "acceptance" }), { status: 200, headers: { "content-type": "application/json" } }))
        : Promise.reject(new Error("ECONNREFUSED")),
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    nowMs: () => now,
  };
  return { files, adapter };
}

async function installWithDefaultEnv(platform: "linux" | "darwin"): Promise<{ readonly exitCode: number; readonly files: Readonly<Record<string, string>> }> {
  const fake = createFakePlatform(platform);
  const deps = createDefaultCliDeps({
    env: { HOME, PATH: "/usr/bin:/bin", ORCA_SERVER_ENTRY: SERVER_ENTRY },
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    serviceAdapter: fake.adapter,
  });
  vi.stubEnv("ORCA_ISOLATED_RUN", undefined);
  try {
    const exitCode = await runOrcaCli(["service", "install"], deps);
    fake.files.delete(SERVER_ENTRY);
    return { exitCode, files: Object.fromEntries(fake.files) };
  } finally {
    vi.unstubAllEnvs();
  }
}

it("第 3 条（主干已绿，防回退）：默认环境下装 Linux 系统服务，写出的服务文件和环境文件（位置 + 内容）跟改之前逐字一样", async () => {
  const out = await installWithDefaultEnv("linux");
  expect(out.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(out.files).toEqual(EXPECTED_LINUX_FILES);
});

it("第 3 条（主干已绿，防回退）：默认环境下装 macOS 系统服务，写出的 plist（位置 + 内容）跟改之前逐字一样", async () => {
  const out = await installWithDefaultEnv("darwin");
  expect(out.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(out.files).toEqual(EXPECTED_DARWIN_FILES);
});

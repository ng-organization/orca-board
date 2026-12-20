// #887 验收测试用的假环境：一个临时目录里放假 Appium、假 xcodebuild WDA（Appium 的孙进程）、假 xcrun。
// 绝不起真实模拟器、不编 WebDriverAgent：PATH 最前面垫的 xcrun / xcodebuild / open 全是假的，
// 假 xcrun 只记账（每次被调时顺手记下假 Appium、假 WDA 当时还活不活），假 xcodebuild 只回答 -version。
// 假 Appium 在 POST /session 时拉起假 WDA，之后不管 DELETE /session 成不成都不替我们收它（模拟真机上 WDA 留下来的情形）。
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

export type GrandchildMode = "ignore-term" | "own-group";
export type DeleteMode = "ok" | "fail" | "reset" | "crash";
export type SimState = "Shutdown" | "Booted";
type Liveness = "alive" | "gone" | "never-started";

export interface FakeAppiumBehavior {
  /** ignore-term：假 WDA 忽略 SIGTERM，和假 Appium 同进程组；own-group：假 WDA 自立进程组（像 detached 起的 xcodebuild）。 */
  readonly grandchild: GrandchildMode;
  readonly post: "ok" | "fail";
  /** ok：200；fail：500；reset：直接掐断连接；crash：假 Appium 收到 DELETE 就退出。 */
  readonly del: DeleteMode;
}

interface XcrunCall {
  readonly args: readonly string[];
  readonly appium: Liveness;
  readonly wda: Liveness;
}

export interface FakeIosWorld {
  readonly udid: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly liveness: () => { readonly appium: Liveness; readonly wda: Liveness };
  readonly xcrunCalls: () => readonly XcrunCall[];
}

const LivenessSchema = z.enum(["alive", "gone", "never-started"]);
const XcrunCallSchema = z.object({ args: z.array(z.string()), appium: LivenessSchema, wda: LivenessSchema });
const createdRoots: string[] = [];

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

function psField(pid: number, field: "stat=" | "command="): string {
  return spawnSync("ps", ["-o", field, "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
}

function readPid(pidDir: string, name: string): number | null {
  const file = join(pidDir, `${name}.pid`);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** kill -0 还在、且不是僵尸，才算活着。 */
function livenessOf(pid: number | null): Liveness {
  if (pid === null) return "never-started";
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    if (errorCode(err) === "ESRCH") return "gone";
    if (errorCode(err) === "EPERM") return "alive";
    throw err;
  }
  const stat = psField(pid, "stat=");
  return stat.length === 0 || stat.startsWith("Z") ? "gone" : "alive";
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** 假 xcrun：记下参数和当时假 Appium / 假 WDA 的死活；simctl list / boot / bootstatus / shutdown 按真机的样子回话。 */
function fakeXcrunScript(configPath: string): string {
  return `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const world = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
const args = process.argv.slice(2);
function liveness(name) {
  const file = path.join(world.pidDir, name + ".pid");
  if (!fs.existsSync(file)) return "never-started";
  const pid = Number(fs.readFileSync(file, "utf8").trim());
  try { process.kill(pid, 0); } catch (err) { return err.code === "ESRCH" ? "gone" : "alive"; }
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return stat === "" || stat.startsWith("Z") ? "gone" : "alive";
}
fs.appendFileSync(world.xcrunLog, JSON.stringify({ args, appium: liveness("appium"), wda: liveness("wda") }) + "\\n");
const state = fs.readFileSync(world.stateFile, "utf8").trim();
function refuse(message, code) { process.stderr.write(message + "\\n"); process.exit(code); }
if (args[0] !== "simctl") refuse("fake xcrun #887: only simctl is faked", 1);
const device = { udid: world.udid, name: "iPhone 17 Fake887", state, isAvailable: true };
const listed = args.includes("booted") && state !== "Booted" ? [] : [device];
switch (args[1]) {
  case "list":
    if (args.includes("-j") || args.includes("--json")) {
      process.stdout.write(JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-0": listed } }) + "\\n");
    } else {
      process.stdout.write("== Devices ==\\n-- iOS 26.0 --\\n" + listed.map((d) => "    " + d.name + " (" + d.udid + ") (" + d.state + ")\\n").join(""));
    }
    break;
  case "boot":
    if (state === "Booted") refuse("Unable to boot device in current state: Booted", 149);
    fs.writeFileSync(world.stateFile, "Booted");
    break;
  case "bootstatus":
    break;
  case "shutdown":
    if (state !== "Booted") refuse("Unable to shutdown device in current state: Shutdown", 149);
    fs.writeFileSync(world.stateFile, "Shutdown");
    break;
  default:
    refuse("fake xcrun #887: simctl " + args[1] + " is not faked", 1);
}
`;
}

/** 假 xcodebuild WDA：按配置忽略 SIGTERM，记下自己的 PID 后一直挂着。 */
function fakeWdaScript(configPath: string): string {
  return `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const world = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
if (world.behavior.grandchild === "ignore-term") process.on("SIGTERM", () => {});
const file = path.join(world.pidDir, "wda.pid");
fs.writeFileSync(file + ".tmp", String(process.pid));
fs.renameSync(file + ".tmp", file);
setInterval(() => {}, 60000);
`;
}

/** 假 Appium：回环端口上回 WebDriver 接口，POST /session 时拉起假 WDA 孙进程，DELETE /session 按配置成功、失败、掐线或崩溃。 */
function fakeAppiumScript(configPath: string): string {
  return `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const world = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, "utf8"));
const args = process.argv.slice(2);
const argValue = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback; };
const pidFile = (name) => path.join(world.pidDir, name + ".pid");
fs.writeFileSync(pidFile("appium") + ".tmp", String(process.pid));
fs.renameSync(pidFile("appium") + ".tmp", pidFile("appium"));
const reply = (res, status, value) => {
  const body = JSON.stringify({ value });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
};
function startWda(caps) {
  const wdaArgs = [world.wdaScript, "build-for-testing", "test-without-building", "-project", "WebDriverAgent.xcodeproj",
    "-derivedDataPath", String(caps["appium:derivedDataPath"]), "-scheme", "WebDriverAgentRunner", "-destination", "id=" + String(caps["appium:udid"])];
  const child = spawn(process.execPath, wdaArgs, { stdio: "ignore", detached: world.behavior.grandchild === "own-group" });
  child.unref();
  return new Promise((resolve) => { const timer = setInterval(() => { if (fs.existsSync(pidFile("wda"))) { clearInterval(timer); resolve(); } }, 10); });
}
function readBody(req) {
  return new Promise((resolve) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8"))); });
}
async function onCreate(req, res) {
  const text = await readBody(req);
  const body = text.length > 0 ? JSON.parse(text) : {};
  const caps = (body.capabilities && body.capabilities.alwaysMatch) || {};
  await startWda(caps);
  if (world.behavior.post === "fail") return reply(res, 500, { error: "session not created", message: "fake appium #887: WDA is up but Safari session failed" });
  return reply(res, 200, { sessionId: "fake-session-887", capabilities: caps });
}
function onDelete(req, res) {
  const mode = world.behavior.del;
  if (mode === "crash") process.exit(1);
  if (mode === "reset") return req.socket.destroy();
  if (mode === "fail") return reply(res, 500, { error: "unknown error", message: "fake appium #887: delete session failed" });
  return reply(res, 200, null);
}
const server = http.createServer((req, res) => {
  const url = req.url || "";
  if (req.method === "POST" && url === "/session") return void onCreate(req, res);
  if (req.method === "DELETE" && /^\\/session\\/[^/]+$/.test(url)) return onDelete(req, res);
  if (req.method === "GET" && url === "/status") return reply(res, 200, { ready: true, message: "fake appium #887" });
  return reply(res, 404, { error: "unknown command", message: "fake appium #887: " + req.method + " " + url });
});
server.listen(Number(argValue("--port", "4723")), argValue("--address", "127.0.0.1"), () => {
  process.stdout.write("[Appium] Appium REST http interface listener started on http://127.0.0.1:" + String(server.address().port) + "\\n");
});
`;
}

function writeFakeBin(binDir: string, configPath: string): void {
  mkdirSync(binDir, { recursive: true });
  writeExecutable(join(binDir, "xcrun"), fakeXcrunScript(configPath));
  writeExecutable(join(binDir, "xcodebuild"), [
    "#!/bin/sh",
    'if [ "$1" = "-version" ]; then printf "Xcode 26.0\\nBuild version 17A887\\n"; exit 0; fi',
    'echo "fake xcodebuild #887: refused $*" >&2; exit 1',
  ].join("\n"));
  writeExecutable(join(binDir, "open"), '#!/bin/sh\necho "fake open #887: refused $*" >&2; exit 1\n');
}

/** 每个用例一个独立的假世界；PATH 用 env.PATH（最前面是假 xcrun / xcodebuild / open）。 */
export function createFakeIosWorld(behavior: FakeAppiumBehavior, initialState: SimState): FakeIosWorld {
  const root = mkdtempSync(join(tmpdir(), "orca-ios-887-"));
  createdRoots.push(root);
  const pidDir = join(root, "pids");
  const appiumHome = join(root, "appium-home");
  const configPath = join(root, "world.json");
  const xcrunLog = join(root, "xcrun-calls.jsonl");
  const udid = randomUUID().toUpperCase();
  for (const dir of [pidDir, join(appiumHome, "node_modules", ".bin"), join(appiumHome, ".appium", "node_modules", "appium-xcuitest-driver")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(root, "package.json"), '{ "type": "commonjs" }\n');
  writeFileSync(join(root, "sim-state"), initialState);
  writeFileSync(xcrunLog, "");
  const wdaScript = join(root, "fake-xcodebuild-wda.js");
  writeFileSync(configPath, JSON.stringify({ behavior, pidDir, udid, xcrunLog, wdaScript, stateFile: join(root, "sim-state") }));
  writeFileSync(wdaScript, fakeWdaScript(configPath));
  writeExecutable(join(appiumHome, "node_modules", ".bin", "appium"), fakeAppiumScript(configPath));
  writeFileSync(join(appiumHome, ".appium", "node_modules", "appium-xcuitest-driver", "package.json"), '{ "version": "13.8.5" }\n');
  const binDir = join(root, "bin");
  writeFakeBin(binDir, configPath);
  return {
    udid,
    env: { ...process.env, PATH: `${binDir}${delimiter}${process.env["PATH"] ?? ""}`, ORCA_IOS_APPIUM_HOME: appiumHome },
    liveness: () => ({ appium: livenessOf(readPid(pidDir, "appium")), wda: livenessOf(readPid(pidDir, "wda")) }),
    xcrunCalls: () =>
      readFileSync(xcrunLog, "utf8").split("\n").filter((line) => line.trim().length > 0).map((line) => parseJson(line, XcrunCallSchema)),
  };
}

/** 先核对命令行里带着本用例的临时目录再 SIGKILL，防止 PID 被别的进程复用时误杀。 */
function killIfOurs(pid: number | null, root: string): void {
  if (pid === null || !psField(pid, "command=").includes(root)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (errorCode(err) !== "ESRCH") throw err;
  }
}

/** 兜底：本用例拉起的假 WDA、假 Appium 一律 SIGKILL，再删临时目录。 */
export function disposeFakeIosWorlds(): void {
  for (const root of createdRoots.splice(0)) {
    for (const name of ["wda", "appium"]) killIfOurs(readPid(join(root, "pids"), name), root);
    rmSync(root, { recursive: true, force: true });
  }
}

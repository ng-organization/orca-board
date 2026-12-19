import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

const APPIUM_CACHE_SUBDIR = join("orca-board", "ios-appium");
const REPORTS_CACHE_SUBDIR = join("orca-board", "ios-sim-reports");
const LOCK_FILE_NAME = "ios-sim-check.lock";
const WDA_APP_RELATIVE_PATH = join(
  "Build",
  "Products",
  "Debug-iphonesimulator",
  "WebDriverAgentRunner-Runner.app",
);

const SimctlDeviceSchema = z.object({
  udid: z.string().min(1),
  name: z.string().min(1),
  state: z.string().optional(),
  isAvailable: z.boolean().optional(),
});

const SimctlDevicesOutputSchema = z.object({
  devices: z.record(z.string(), z.array(SimctlDeviceSchema)),
});

interface IosSimulatorDevice {
  readonly udid: string;
  readonly name: string;
  readonly runtime: string;
  readonly state: string;
}

export type IosSimEnvResult =
  | {
      readonly ok: true;
      readonly appiumHome: string;
      readonly appiumBin: string;
      readonly appiumDotHome: string;
      readonly wdaDerivedDataPath: string;
      readonly usePrebuiltWda: boolean;
      readonly simulator: IosSimulatorDevice;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type OutDirValidationResult =
  | { readonly ok: true; readonly outDir: string }
  | { readonly ok: false; readonly reason: string };

export function resolveRepoRoot(): string {
  return resolve(import.meta.dirname, "..", "..", "..");
}

function readEnv(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = env[key];
  if (value === undefined || value.trim().length === 0) return undefined;
  return value.trim();
}

function resolveCacheRoot(env: Readonly<Record<string, string | undefined>>): string {
  const xdg = readEnv(env, "XDG_CACHE_HOME");
  if (xdg !== undefined) return resolve(xdg);
  const home = readEnv(env, "HOME") ?? homedir();
  return join(home, ".cache");
}

function formatRunTimestamp(date: Date = new Date()): string {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

function resolveDefaultOutDir(
  env: Readonly<Record<string, string | undefined>>,
  now: Date = new Date(),
): string {
  return join(resolveCacheRoot(env), REPORTS_CACHE_SUBDIR, formatRunTimestamp(now));
}

function realpathNearestExisting(targetPath: string): string {
  let current = resolve(targetPath);
  const suffixParts: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    suffixParts.unshift(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    current = parent;
  }
  const resolvedBase = existsSync(current) ? realpathSync(current) : current;
  return suffixParts.length > 0 ? join(resolvedBase, ...suffixParts) : resolvedBase;
}

export function isPathInsideDir(candidate: string, parentDir: string): boolean {
  const rel = relative(parentDir, candidate);
  if (rel.length === 0) return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function validateOutDir(
  rawOutDir: string | undefined,
  repoRoot: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): OutDirValidationResult {
  if (rawOutDir === undefined) {
    return { ok: true, outDir: resolveDefaultOutDir(env) };
  }
  const trimmed = rawOutDir.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Refused: --out-dir 不能为空。" };
  }
  const absoluteTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
  const realTarget = realpathNearestExisting(absoluteTarget);
  const realRepo = realpathNearestExisting(repoRoot);
  if (isPathInsideDir(realTarget, realRepo) || isPathInsideDir(absoluteTarget, resolve(repoRoot))) {
    return {
      ok: false,
      reason: `Refused: --out-dir 不能指向仓库目录内（${trimmed}），请改用仓库外的目录（默认 ~/.cache/orca-board/ios-sim-reports/<时间戳>/）。`,
    };
  }
  return { ok: true, outDir: absoluteTarget };
}

export function validateLoopbackUrl(rawUrl: string): OutDirValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `Refused: --url 不是合法地址（${message}）。` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Refused: --url 只允许 http 或 https 回环地址。" };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") {
    return {
      ok: false,
      reason: `Refused: --url 只允许回环地址（127.0.0.1 / localhost），收到 "${parsed.hostname}"。`,
    };
  }
  return { ok: true, outDir: parsed.toString() };
}

function pickSimulatorDevice(
  devicesByRuntime: Readonly<Record<string, readonly z.infer<typeof SimctlDeviceSchema>[]>>,
  requestedUdid: string | undefined,
): { readonly ok: true; readonly device: IosSimulatorDevice } | { readonly ok: false; readonly reason: string } {
  const candidates: IosSimulatorDevice[] = [];
  for (const [runtime, devices] of Object.entries(devicesByRuntime)) {
    if (!runtime.includes("iOS")) continue;
    for (const dev of devices) {
      if (dev.isAvailable === false || !dev.name.includes("iPhone")) continue;
      candidates.push({ udid: dev.udid, name: dev.name, runtime, state: dev.state ?? "Shutdown" });
    }
  }
  if (requestedUdid !== undefined) {
    const matched = candidates.find((item) => item.udid === requestedUdid);
    return matched !== undefined
      ? { ok: true, device: matched }
      : { ok: false, reason: `未找到可用的 iOS 模拟器（UDID: ${requestedUdid}）。` };
  }
  const first = candidates.find((item) => item.state === "Booted") ?? candidates[0];
  return first !== undefined
    ? { ok: true, device: first }
    : { ok: false, reason: "本机未找到可用的 iPhone iOS 模拟器。" };
}

function findAvailableIphone(
  env: Readonly<Record<string, string | undefined>>,
  requestedUdid: string | undefined,
): { readonly ok: true; readonly device: IosSimulatorDevice } | { readonly ok: false; readonly reason: string } {
  const result = spawnSync("xcrun", ["simctl", "list", "devices", "available", "-j"], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...env },
  });
  if (result.error !== undefined || result.status !== 0) {
    return { ok: false, reason: "无法执行 xcrun simctl 查询 iOS 模拟器（Xcode 或命令行工具未就绪）。" };
  }
  try {
    const parsed = parseJson(result.stdout, SimctlDevicesOutputSchema);
    return pickSimulatorDevice(parsed.devices, requestedUdid);
  } catch (err: unknown) {
    return { ok: false, reason: `解析 iOS 模拟器列表失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

function resolveAppiumPaths(env: Readonly<Record<string, string | undefined>>): {
  readonly appiumHome: string;
  readonly appiumBin: string;
  readonly appiumDotHome: string;
  readonly xcuitestPkgPath: string;
  readonly wdaDerivedDataPath: string;
} {
  const configured = readEnv(env, "ORCA_IOS_APPIUM_HOME");
  const appiumHome =
    configured !== undefined ? resolve(configured) : join(resolveCacheRoot(env), APPIUM_CACHE_SUBDIR);
  const appiumDotHome = join(appiumHome, ".appium");
  return {
    appiumHome,
    appiumBin: join(appiumHome, "node_modules", ".bin", "appium"),
    appiumDotHome,
    xcuitestPkgPath: join(appiumDotHome, "node_modules", "appium-xcuitest-driver", "package.json"),
    wdaDerivedDataPath: join(appiumHome, "wda-derived-data"),
  };
}

export function detectIosSimEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  requestedUdid?: string,
  platform: NodeJS.Platform = process.platform,
): IosSimEnvResult {
  if (platform !== "darwin") {
    return { ok: false, reason: `当前系统是 ${platform}，仅 macOS 支持 Xcode 与 iOS 模拟器。` };
  }
  const xcodeCheck = spawnSync("xcodebuild", ["-version"], {
    stdio: "ignore",
    timeout: 5_000,
    env: { ...env },
  });
  if (xcodeCheck.error !== undefined || xcodeCheck.status !== 0) {
    return { ok: false, reason: "未检测到可用的 Xcode（xcodebuild 执行失败或不存在）。" };
  }
  const simResult = findAvailableIphone(env, requestedUdid);
  if (!simResult.ok) return simResult;

  const paths = resolveAppiumPaths(env);
  if (!existsSync(paths.appiumBin)) {
    return {
      ok: false,
      reason: `未检测到独立安装的 Appium（期望路径下存在 node_modules/.bin/appium；可通过 ORCA_IOS_APPIUM_HOME 指定）。`,
    };
  }
  if (!existsSync(paths.xcuitestPkgPath)) {
    return {
      ok: false,
      reason: "已检测到 Appium，但未安装 xcuitest 驱动（appium-xcuitest-driver）。",
    };
  }
  const usePrebuiltWda = existsSync(join(paths.wdaDerivedDataPath, WDA_APP_RELATIVE_PATH));
  return {
    ok: true,
    appiumHome: paths.appiumHome,
    appiumBin: paths.appiumBin,
    appiumDotHome: paths.appiumDotHome,
    wdaDerivedDataPath: paths.wdaDerivedDataPath,
    usePrebuiltWda,
    simulator: simResult.device,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") {
      return false;
    }
    if (err instanceof Error && "code" in err && err.code === "EPERM") {
      return true;
    }
    throw err;
  }
}

export interface SingletonLock {
  readonly lockPath: string;
  readonly release: () => void;
}

function writeLockFile(lockPath: string): SingletonLock {
  const fd = openSync(lockPath, "wx");
  writeFileSync(fd, `${String(process.pid)}\n`, "utf8");
  closeSync(fd);
  return createLockHandle(lockPath);
}

export function acquireSingletonLock(
  env: Readonly<Record<string, string | undefined>>,
): { readonly ok: true; readonly lock: SingletonLock } | { readonly ok: false; readonly reason: string } {
  const lockDir = join(resolveCacheRoot(env), "orca-board");
  mkdirSync(lockDir, { recursive: true });
  const lockPath = join(lockDir, LOCK_FILE_NAME);
  try {
    return { ok: true, lock: writeLockFile(lockPath) };
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) {
      return { ok: false, reason: `创建单例锁失败：${err instanceof Error ? err.message : String(err)}` };
    }
    const existingPid = Number(readFileSync(lockPath, "utf8").trim());
    if (Number.isInteger(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
      return { ok: false, reason: `已有另一个 iOS 模拟器检查进程在运行（PID ${String(existingPid)}），模拟器一次只能跑一个。` };
    }
    unlinkSync(lockPath);
    return { ok: true, lock: writeLockFile(lockPath) };
  }
}

function createLockHandle(lockPath: string): SingletonLock {
  let released = false;
  return {
    lockPath,
    release: () => {
      if (released) return;
      released = true;
      if (existsSync(lockPath)) {
        unlinkSync(lockPath);
      }
    },
  };
}

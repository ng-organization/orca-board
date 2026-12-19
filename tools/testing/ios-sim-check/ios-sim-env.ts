import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import {
  extractPortFromUrl,
  findOwnerCopyCollisions,
  resolveXdgCacheHome,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { acquireSingletonLock } from "./ios-sim-lock.ts";

export { acquireSingletonLock };

const APPIUM_CACHE_SUBDIR = join("orca-board", "ios-appium");
const REPORTS_CACHE_SUBDIR = join("orca-board", "ios-sim-reports");
const WDA_PRODUCTS_SUBDIR = join("Build", "Products");
const WDA_APP_RELATIVE_PATH = join(WDA_PRODUCTS_SUBDIR, "Debug-iphonesimulator", "WebDriverAgentRunner-Runner.app");
const WDA_STAMP_FILE = ".orca-wda-stamp.json";

const PINNED_APPIUM_SPEC = "appium@4.0.2";
const PINNED_XCUITEST_SPEC = "appium-xcuitest-driver@13.8.5";
const APPIUM_INSTALL_HINT =
  `安装命令（独立缓存目录，不改仓库依赖）：mkdir -p ~/.cache/orca-board/ios-appium && npm --prefix ~/.cache/orca-board/ios-appium install --save-exact ${PINNED_APPIUM_SPEC} && APPIUM_HOME=~/.cache/orca-board/ios-appium/.appium ~/.cache/orca-board/ios-appium/node_modules/.bin/appium driver install --source=npm ${PINNED_XCUITEST_SPEC}`;

const SimctlDeviceSchema = z.object({
  udid: z.string().min(1),
  name: z.string().min(1),
  state: z.string().optional(),
  isAvailable: z.boolean().optional(),
});
const SimctlDevicesOutputSchema = z.object({ devices: z.record(z.string(), z.array(SimctlDeviceSchema)) });
const PackageVersionSchema = z.object({ version: z.string().min(1) });
const WdaStampSchema = z.object({ xcodeVersion: z.string().min(1), xcuitestVersion: z.string().min(1) });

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
      readonly xcodeVersion: string;
      readonly xcuitestVersion: string;
      readonly simulator: IosSimulatorDevice;
    }
  | { readonly ok: false; readonly reason: string };

export type PathValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

export function resolveRepoRoot(): string {
  return resolve(import.meta.dirname, "..", "..", "..");
}

function readEnv(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = env[key];
  if (value === undefined || value.trim().length === 0) return undefined;
  return value.trim();
}

function resolveDefaultOutDir(env: Readonly<Record<string, string | undefined>>, now: Date = new Date()): string {
  const ts = now.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  return join(resolveXdgCacheHome({ env }), REPORTS_CACHE_SUBDIR, ts);
}

/**
 * Resolves the canonical path using `realpathSync.native` so case-insensitive
 * filesystems (macOS APFS) cannot bypass containment checks by changing casing.
 */
function realpathNativeNearest(targetPath: string): string {
  let current = resolve(targetPath);
  const suffixParts: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    suffixParts.unshift(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    current = parent;
  }
  const resolvedBase = existsSync(current) ? realpathSync.native(current) : current;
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
): PathValidationResult {
  if (rawOutDir === undefined) {
    return { ok: true, value: resolveDefaultOutDir(env) };
  }
  const trimmed = rawOutDir.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Refused: --out-dir 不能为空。" };
  }
  const absoluteTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
  const realTarget = realpathNativeNearest(absoluteTarget);
  const realRepo = realpathNativeNearest(repoRoot);
  if (isPathInsideDir(realTarget, realRepo) || isPathInsideDir(absoluteTarget, resolve(repoRoot))) {
    return {
      ok: false,
      reason: `Refused: --out-dir 不能指向仓库目录内（${trimmed}），请改用仓库外的目录（默认 ~/.cache/orca-board/ios-sim-reports/<时间戳>/）。`,
    };
  }
  const ownerCollisions = findOwnerCopyCollisions({ dirs: [realTarget, absoluteTarget] });
  if (ownerCollisions.length > 0) {
    return { ok: false, reason: `Refused: --out-dir 与交办人在用看板目录冲突（${ownerCollisions[0]?.message ?? ""}）。` };
  }
  return { ok: true, value: absoluteTarget };
}

export function validateLoopbackUrl(rawUrl: string): PathValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err: unknown) {
    return { ok: false, reason: `Refused: --url 不是合法地址（${err instanceof Error ? err.message : String(err)}）。` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Refused: --url 只允许 http 或 https 回环地址。" };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "Refused: --url 不允许携带用户名或密码。" };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") {
    return { ok: false, reason: `Refused: --url 只允许回环地址（127.0.0.1 / localhost），收到 "${parsed.hostname}"。` };
  }
  const port = extractPortFromUrl(parsed.toString());
  if (port !== null) {
    const collisions = findOwnerCopyCollisions({ ports: [port] });
    if (collisions.length > 0) {
      return { ok: false, reason: `Refused: --url 端口与交办人在用看板冲突（${collisions[0]?.message ?? ""}）。` };
    }
  }
  return { ok: true, value: parsed.toString() };
}

function parseIosRuntimeVersion(runtime: string): readonly number[] {
  const match = /iOS-(\d+(?:-\d+)*)/u.exec(runtime);
  if (match?.[1] === undefined) return [0];
  return match[1].split("-").map((part) => Number(part));
}

function compareVersionDesc(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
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
  const unbooted = candidates
    .filter((item) => item.state !== "Booted")
    .sort((a, b) => compareVersionDesc(parseIosRuntimeVersion(a.runtime), parseIosRuntimeVersion(b.runtime)));
  const chosen = unbooted[0];
  return chosen !== undefined
    ? { ok: true, device: chosen }
    : { ok: false, reason: "本机未找到空闲可用的 iPhone iOS 模拟器（已启动的模拟器不会擅自占用，如需指定请传 --udid）。" };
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
    return pickSimulatorDevice(parseJson(result.stdout, SimctlDevicesOutputSchema).devices, requestedUdid);
  } catch (err: unknown) {
    return { ok: false, reason: `解析 iOS 模拟器列表失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

function readJsonVersion(filePath: string): string {
  try {
    return parseJson(readFileSync(filePath, "utf8"), PackageVersionSchema).version;
  } catch (err: unknown) {
    if (err instanceof Error) return "unknown";
    throw err;
  }
}

function canReusePrebuiltWda(wdaDerivedDataPath: string, xcodeVersion: string, xcuitestVersion: string): boolean {
  if (!existsSync(join(wdaDerivedDataPath, WDA_APP_RELATIVE_PATH))) return false;
  const productsDir = join(wdaDerivedDataPath, WDA_PRODUCTS_SUBDIR);
  if (!existsSync(productsDir)) return false;
  const hasXctestrun = readdirSync(productsDir).some((name) => name.endsWith(".xctestrun"));
  if (!hasXctestrun) return false;
  const stampPath = join(wdaDerivedDataPath, WDA_STAMP_FILE);
  if (!existsSync(stampPath)) return true;
  try {
    const stamp = parseJson(readFileSync(stampPath, "utf8"), WdaStampSchema);
    return stamp.xcodeVersion === xcodeVersion && stamp.xcuitestVersion === xcuitestVersion;
  } catch (err: unknown) {
    if (err instanceof Error) return false;
    throw err;
  }
}

export function writeWdaStamp(wdaDerivedDataPath: string, xcodeVersion: string, xcuitestVersion: string): void {
  if (!existsSync(wdaDerivedDataPath)) return;
  writeFileSync(join(wdaDerivedDataPath, WDA_STAMP_FILE), `${JSON.stringify({ xcodeVersion, xcuitestVersion })}\n`, "utf8");
}

function resolveAppiumPaths(env: Readonly<Record<string, string | undefined>>) {
  const configured = readEnv(env, "ORCA_IOS_APPIUM_HOME");
  const appiumHome =
    configured !== undefined ? resolve(configured) : join(resolveXdgCacheHome({ env }), APPIUM_CACHE_SUBDIR);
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
  const xcodeCheck = spawnSync("xcodebuild", ["-version"], { encoding: "utf8", timeout: 5_000, env: { ...env } });
  if (xcodeCheck.error !== undefined || xcodeCheck.status !== 0) {
    return { ok: false, reason: "未检测到可用的 Xcode（xcodebuild 执行失败或不存在）。" };
  }
  const xcodeVersion = (xcodeCheck.stdout.trim().split("\n")[0] ?? "unknown").trim();
  const simResult = findAvailableIphone(env, requestedUdid);
  if (!simResult.ok) return simResult;

  const paths = resolveAppiumPaths(env);
  if (!existsSync(paths.appiumBin)) {
    return { ok: false, reason: `未检测到独立安装的 Appium（可通过 ORCA_IOS_APPIUM_HOME 指定）。${APPIUM_INSTALL_HINT}` };
  }
  if (!existsSync(paths.xcuitestPkgPath)) {
    return { ok: false, reason: `已检测到 Appium，但未安装 xcuitest 驱动。${APPIUM_INSTALL_HINT}` };
  }
  const xcuitestVersion = readJsonVersion(paths.xcuitestPkgPath);
  return {
    ok: true,
    appiumHome: paths.appiumHome,
    appiumBin: paths.appiumBin,
    appiumDotHome: paths.appiumDotHome,
    wdaDerivedDataPath: paths.wdaDerivedDataPath,
    usePrebuiltWda: canReusePrebuiltWda(paths.wdaDerivedDataPath, xcodeVersion, xcuitestVersion),
    xcodeVersion,
    xcuitestVersion,
    simulator: simResult.device,
  };
}

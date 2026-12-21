import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import {
  DEFAULT_DARWIN_LABEL,
  parseLaunchdPlistEnvironment,
} from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { buildFakeLaunchctl } from "../shared/owner-copy-sandbox.e2e-helper.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { createDefaultServicePlatformAdapter, type CommandExecResult, type ServicePlatformAdapter } from "./service-platform.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempSandbox(): Promise<{
  readonly root: string;
  readonly home: string;
  readonly orcaHome: string;
  readonly fakeBin: string;
  readonly logFile: string;
  readonly stateDir: string;
  readonly serverEntry: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "orca-darwin-fake-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const orcaHome = join(root, "iso");
  const fakeBin = join(root, "fakebin");
  const stateDir = join(root, "launchd-state");
  const serverEntry = join(root, "server.mjs");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(fakeBin, { recursive: true, mode: 0o700 });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(serverEntry, "export {};\n", "utf8");
  return { root, home, orcaHome, fakeBin, logFile: join(root, "managers.log"), stateDir, serverEntry };
}

it("drives real installDarwinService and uninstallDarwinService against stateful fake launchctl on any POSIX host", async () => {
  const sb = await makeTempSandbox();
  const launchctlPath = join(sb.fakeBin, "launchctl");
  await writeFile(
    launchctlPath,
    buildFakeLaunchctl(sb.logFile, sb.stateDir, true),
    { encoding: "utf8", mode: 0o755 },
  );
  await chmod(launchctlPath, 0o755);

  const env: Record<string, string> = {
    HOME: sb.home,
    PATH: `${sb.fakeBin}${delimiter}${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    ORCA_HOME: sb.orcaHome,
    ORCA_ISOLATED_RUN: "1",
    ORCA_SERVER_ENTRY: sb.serverEntry,
    HC_SESSION: "orca-verify-deadbeef",
    XDG_RUNTIME_DIR: join(sb.root, "run"),
    ORCA_LANG: "en",
  };
  vi.stubEnv("PATH", env["PATH"] ?? "");
  vi.stubEnv("ORCA_ISOLATED_RUN", "1");

  const adapter = createDefaultServicePlatformAdapter({ platform: "darwin" });
  const installDeps = createDefaultCliDeps({
    env,
    homeDir: sb.home,
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    serviceAdapter: adapter,
  });
  await runOrcaCli(["service", "install", "--timeout-ms", "500"], installDeps);

  const launchAgentsDir = join(sb.home, "Library", "LaunchAgents");
  const plists = await readdir(launchAgentsDir);
  expect(plists).toHaveLength(1);
  const plistName = plists[0] ?? "";
  expect(plistName).toMatch(/^io\.orca-board\.s-[0-9a-f]{8}\.plist$/u);

  const plistText = await readFile(join(launchAgentsDir, plistName), "utf8");
  const plistEnv = parseLaunchdPlistEnvironment(plistText);
  expect(plistEnv["ORCA_ISOLATED_RUN"]).toBe("1");
  expect(plistEnv["ORCA_HOME"]).toBe(sb.orcaHome);
  expect(plistEnv["HC_SESSION"]).toBe("orca-verify-deadbeef");
  expect(plistEnv["XDG_RUNTIME_DIR"]).toBe(join(sb.root, "run"));
  expect(plistEnv["ORCA_SERVICE_MODE"]).toBe("1");

  const label = plistName.replace(/\.plist$/u, "");
  const uninstallDeps = createDefaultCliDeps({
    env,
    homeDir: sb.home,
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    serviceAdapter: adapter,
  });
  expect(await runOrcaCli(["service", "uninstall"], uninstallDeps)).toBe(CLI_EXIT_CODES.OK);
  expect(await readdir(launchAgentsDir)).toEqual([]);

  const logLines = (await readFile(sb.logFile, "utf8")).trim().split("\n");
  expect(logLines.some((line) => line.startsWith("launchctl bootstrap ") && line.includes(plistName))).toBe(true);
  expect(logLines.some((line) => line.startsWith("launchctl bootout ") && line.includes(`/${label}`))).toBe(true);
  expect(logLines.some((line) => line.includes(DEFAULT_DARWIN_LABEL))).toBe(false);
});

// ---------- #1034 验收预写（第 1、2、5 条）：macOS 常驻服务调度级别（plist 的 ProcessType）不再用低优先级 Background，定档 Interactive ----------
// 经 runOrcaCli + createDefaultCliDeps + 进程内假 ServicePlatformAdapter 跑：launchctl 在内存里答，bootstrap 时记下当时磁盘上的 plist；
// plist 落一次性临时目录的真实文件，绝不碰本机 launchd。旧版 plist 按改动前装服务逐字生成的格式手写，带自定义端口与含空格的数据目录。
const NAME_1034 = "orca-1034";
const LABEL_1034 = `io.orca-board.${NAME_1034}`;
const OK_1034: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
const BACKGROUND_TYPE = /<key>ProcessType<\/key>\s*<string>\s*Background\s*<\/string>/u;

/** 最小 XML plist → 对象：只认 launchd plist 用到的 dict / array / key / string / integer / true / false，用来按字段比对。 */
function parsePlist(xml: string): Record<string, unknown> {
  const body = /<plist[^>]*>([\s\S]*)<\/plist>/u.exec(xml)?.[1] ?? "";
  const json = body
    .replace(/<key>([^<]*)<\/key>/gu, (...g: string[]) => `${JSON.stringify(g[1] ?? "")}:`)
    .replace(/<string>([^<]*)<\/string>|<string\/>/gu, (...g: (string | undefined)[]) => `${JSON.stringify(g[1] ?? "")},`)
    .replace(/<integer>(-?\d+)<\/integer>/gu, "$1,").replace(/<(true|false)\/>/gu, "$1,")
    .replace(/<dict\/>/gu, "{},").replace(/<array\/>/gu, "[],")
    .replace(/<dict>/gu, "{").replace(/<\/dict>/gu, "},").replace(/<array>/gu, "[").replace(/<\/array>/gu, "],")
    .replace(/,(\s*[}\]])/gu, "$1").trim().replace(/,$/u, "");
  return parseJson(json, z.record(z.string(), z.unknown()));
}
const withoutProcessType = (d: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(d).filter(([k]) => k !== "ProcessType"));

interface Launchd1034 {
  readonly root: string; readonly home: string; readonly plist: string; readonly calls: string[];
  readonly loads: { readonly domain: string; readonly text: string }[]; readonly job: { up: boolean; pid: number }; readonly adapter: ServicePlatformAdapter;
}

async function launchctl1034(f: Launchd1034, guiDomain: boolean, bin: string, args: readonly string[]): Promise<CommandExecResult> {
  f.calls.push(`${bin} ${args.join(" ")}`);
  const [sub, a = "", b = ""] = args;
  const out = (exitCode: number, stdout: string, stderr = ""): CommandExecResult => ({ ...OK_1034, exitCode, stdout, stderr });
  if (bin !== "launchctl") return { ...OK_1034, exitCode: null, stderr: `${bin}: not found`, spawnErrorCode: "ENOENT" };
  if (sub === "print" && /^(?:gui|user)\/501$/u.test(a)) return a.startsWith("gui/") && !guiDomain ? out(113, "", "Could not find domain") : out(0, "domain ok\n");
  if (sub === "print") return f.job.up ? out(0, `${a} = {\n\tstate = running\n\tpid = ${String(f.job.pid)}\n}\n`) : out(113, "", "Could not find service");
  if (sub === "bootout") f.job.up = false;
  if (sub === "bootstrap") {
    f.loads.push({ domain: a, text: await readFile(b, "utf8") });
    Object.assign(f.job, { up: true, pid: f.job.pid + 1 });
  }
  return OK_1034;
}

async function createLaunchd1034(guiDomain = true): Promise<Launchd1034> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orca-1034-")));
  tempDirs.push(root);
  const inside = (p: string): boolean => p.startsWith(`${root}/`);
  const home = join(root, "home");
  const f: Launchd1034 = {
    root, home, plist: join(home, "Library", "LaunchAgents", `${LABEL_1034}.plist`), calls: [], loads: [], job: { up: false, pid: 7000 },
    adapter: {
      platform: "darwin", execPath: join(root, "node", "bin", "node"), getUid: () => 501,
      runCommand: (bin, args) => launchctl1034(f, guiDomain, bin, args),
      writeFileAtomic: async (p, content, mode) => {
        if (!inside(p)) throw new Error(`fake platform refuses to write ${p}`);
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, content, { encoding: "utf8", mode });
      },
      readFileIfExists: async (p) => (inside(p) && existsSync(p) ? readFile(p, "utf8") : null),
      removeFileIfExists: async (p) => (inside(p) && existsSync(p) ? unlink(p).then(() => true) : false),
      fileExists: (p) => Promise.resolve(inside(p) && existsSync(p)),
      fetchImpl: () => (f.job.up ? Promise.resolve(Response.json({ ok: true, shuttingDown: false, pid: f.job.pid, contractVersion: "verify-1034" })) : Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1"))),
      sleep: () => new Promise<void>((done) => { setImmediate(done); }),
      nowMs: () => 1_766_000_000_000 + f.calls.length * 50,
      isProcessAlive: (pid) => f.job.up && pid === f.job.pid,
    },
  };
  await writeFile(join(root, "index.js"), "export {};\n", "utf8");
  return f;
}

async function runService1034(f: Launchd1034, action: "install" | "restart"): Promise<{ readonly exitCode: number; readonly out: string }> {
  let out = "";
  const deps = createDefaultCliDeps({
    env: { HOME: f.home, PATH: "/usr/bin:/bin", ORCA_LANG: "en", ORCA_SERVER_ENTRY: join(f.root, "index.js") },
    homeDir: f.home, realHomeDir: f.home, cwd: f.root, writeStdout: (t) => { out += t; }, writeStderr: (t) => { out += t; },
    serviceAdapter: f.adapter, fetchImpl: f.adapter.fetchImpl,
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "failed", detail: "tailscale disabled in test" }),
  });
  return { exitCode: await runOrcaCli(["service", action, "--name", NAME_1034, "--timeout-ms", "5000"], deps), out };
}

/** 改动前版本装服务时逐字写出的 plist（processType 为 null：更老的版本没写 ProcessType），并当作已加载在跑。 */
async function seedLegacyPlist(f: Launchd1034, processType: string | null, sessionType?: string): Promise<string> {
  const env = { HOME: f.home, ORCA_DATA_DIR: join(f.root, "Application Support", "orca-data"), ORCA_PORT: "48123", ORCA_SERVICE_MODE: "1", PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
  const pair = (key: string, value: string): string[] => [`  <key>${key}</key>`, `  ${value}`];
  const text = [
    '<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', '<plist version="1.0">', "<dict>",
    ...pair("Label", `<string>${LABEL_1034}</string>`),
    "  <key>ProgramArguments</key>", "  <array>", `    <string>${join(f.root, "old-node", "bin", "node")}</string>`, `    <string>${join(f.root, "old-checkout", "apps", "server", "src", "index.ts")}</string>`, "  </array>",
    "  <key>EnvironmentVariables</key>", "  <dict>", ...Object.entries(env).flatMap(([k, v]) => [`    <key>${k}</key>`, `    <string>${v}</string>`]), "  </dict>",
    ...pair("RunAtLoad", "<true/>"), "  <key>KeepAlive</key>", "  <dict>", "    <key>SuccessfulExit</key>", "    <false/>", "  </dict>",
    ...pair("ThrottleInterval", "<integer>2</integer>"), ...pair("ExitTimeOut", "<integer>15</integer>"),
    ...(processType !== null ? pair("ProcessType", `<string>${processType}</string>`) : []),
    ...(sessionType !== undefined ? pair("LimitLoadToSessionType", `<string>${sessionType}</string>`) : []),
    ...pair("StandardOutPath", "<string>/dev/null</string>"), ...pair("StandardErrorPath", "<string>/dev/null</string>"), "</dict>", "</plist>", "",
  ].join("\n");
  await mkdir(dirname(f.plist), { recursive: true });
  await writeFile(f.plist, text, { encoding: "utf8", mode: 0o600 });
  f.job.up = true;
  return text;
}

async function onlyInstalledPlist(f: Launchd1034): Promise<string> {
  expect(await readdir(dirname(f.plist))).toEqual([`${LABEL_1034}.plist`]);
  return readFile(f.plist, "utf8");
}

it("#1034 第 1 条：macOS 上 orca service install 生成的 LaunchAgent plist 中 ProcessType 为 Interactive，不再出现 ProcessType=Background", async () => {
  const f = await createLaunchd1034();
  const run = await runService1034(f, "install");
  expect(run.exitCode, run.out).toBe(CLI_EXIT_CODES.OK);
  const text = await onlyInstalledPlist(f);
  expect({ processType: parsePlist(text)["ProcessType"], background: BACKGROUND_TYPE.test(text), loaded: f.loads.map((l) => parsePlist(l.text)["ProcessType"]) }, text)
    .toEqual({ processType: "Interactive", background: false, loaded: ["Interactive"] });
});

it("#1034 第 1 条：没有桌面会话、回落 user/<uid> 时 orca service install 的 ProcessType 同样为 Interactive，LimitLoadToSessionType=Background 照旧保留", async () => {
  const f = await createLaunchd1034(false);
  const run = await runService1034(f, "install");
  expect(run.exitCode, run.out).toBe(CLI_EXIT_CODES.OK);
  const text = await onlyInstalledPlist(f);
  const plist = parsePlist(text);
  expect({ processType: plist["ProcessType"], session: plist["LimitLoadToSessionType"], background: BACKGROUND_TYPE.test(text), domains: f.loads.map((l) => l.domain) }, text)
    .toEqual({ processType: "Interactive", session: "Background", background: false, domains: ["user/501"] });
});

it.each([
  { label: "Background", processType: "Background", sessionType: undefined, domain: "gui/501" },
  { label: "Background（无桌面 user/<uid> 回落，带 LimitLoadToSessionType=Background）", processType: "Background", sessionType: "Background", domain: "user/501" },
  { label: "缺失", processType: null, sessionType: undefined, domain: "gui/501" },
])("#1034 第 2 条：已装 plist 的 ProcessType 为 $label 时，orca service restart（升级脚本与 orca upgrade 共用的重启入口）把它改写为 Interactive 并重新 bootstrap，Label / ProgramArguments / EnvironmentVariables（自定义端口、数据目录）/ LimitLoadToSessionType 等其余字段原样保留", async ({ processType, sessionType, domain }) => {
  const f = await createLaunchd1034();
  const original = await seedLegacyPlist(f, processType, sessionType);
  const run = await runService1034(f, "restart");
  expect(run.exitCode, run.out).toBe(CLI_EXIT_CODES.OK);
  const after = await readFile(f.plist, "utf8");
  expect({ processType: parsePlist(after)["ProcessType"], background: BACKGROUND_TYPE.test(after) }, after).toEqual({ processType: "Interactive", background: false });
  expect(withoutProcessType(parsePlist(after))).toEqual(withoutProcessType(parsePlist(original)));
  const [lastBootout, lastBootstrap] = [f.calls.findLastIndex((c) => c.startsWith("launchctl bootout ")), f.calls.findLastIndex((c) => c.startsWith("launchctl bootstrap "))];
  const loaded = f.loads.at(-1);
  expect({ loadedType: parsePlist(loaded?.text ?? "")["ProcessType"], domain: loaded?.domain, unloadedFirst: lastBootout >= 0 && lastBootout < lastBootstrap }, f.calls.join("\n"))
    .toEqual({ loadedType: "Interactive", domain, unloadedFirst: true });
});

it("#1034 第 2 条：已装 plist 已经是 Interactive 时 orca service restart 照常成功，配置不被破坏", async () => {
  const f = await createLaunchd1034();
  const original = await seedLegacyPlist(f, "Interactive");
  const run = await runService1034(f, "restart");
  expect(run.exitCode, run.out).toBe(CLI_EXIT_CODES.OK);
  expect({ after: parsePlist(await readFile(f.plist, "utf8")), loaded: f.loads.map((l) => parsePlist(l.text)["ProcessType"]) }).toEqual({ after: parsePlist(original), loaded: ["Interactive"] });
});

it("#1034 第 5 条：docs/adr/ 下有新 ADR 记录 ProcessType 定档 Interactive，含「## 考虑过的做法」比较 Background / Standard / Interactive 与忙时实测数字", async () => {
  const adrDir = new URL("../../../../docs/adr/", import.meta.url);
  const names = (await readdir(adrDir)).filter((n) => n.endsWith(".md"));
  const docs = await Promise.all(names.map(async (name) => ({ name, text: await readFile(new URL(name, adrDir), "utf8") })));
  const adr = docs.find((d) => d.text.includes("ProcessType") && d.text.includes("Interactive"));
  expect(adr?.name, names.join("\n")).toBeDefined();
  const text = adr?.text ?? "";
  const considered = /^## 考虑过的做法[ \t]*$([\s\S]*?)(?=^## |(?![\s\S]))/mu.exec(text)?.[1] ?? "";
  expect({
    section: considered.trim().length > 0,
    missingOptions: ["Background", "Standard", "Interactive"].filter((word) => !considered.includes(word)),
    standardNumbers: /5[,.]?031|5\.03|6[,.]?640|6\.64|5[,.]?968/u.test(text),
    interactiveNumbers: /192\.7|\b193\b|210\.9|\b211\b|202\.4/u.test(text),
    busyLoad: /(?:负载|load)[^\n]{0,24}?\b(?:8\d|9\d)\b/iu.test(text),
  }, adr?.name).toEqual({ section: true, missingOptions: [], standardNumbers: true, interactiveNumbers: true, busyLoad: true });
});

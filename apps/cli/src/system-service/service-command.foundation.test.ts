// #827 验收预写（AC1–AC4）：常驻服务地基。全部走 runOrcaCli + 内存替身平台，不碰本机 launchd/systemd，也不向真实进程发信号。
// 旧 PID 存活探测由实现自选通道，替身都按同一份假进程表回答：process.kill(pid, 0)（测试里被截住，假 PID 永远不会发出真信号）、
// runCommand 的 `kill -0 <pid>` / `ps -p <pid>`，或平台适配器上新增的、名字含 alive / exist / running 的可选方法（传 pid，返回布尔）。
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CLI_DETAIL_I18N_KEYS, CLI_EXIT_CODES, createDefaultCliDeps, createI18nCliTranslator, parseLaunchdPlistEnvironment,
  parseServiceCommandArgs, parseSystemdEnvFile, runOrcaCli, type CommandExecResult, type ServicePlatformAdapter,
} from "../index.ts";

type Platform = "linux" | "darwin";
type Lang = "zh-CN" | "en";
type Env = Readonly<Record<string, string>>;
interface TailscaleSnapshot { readonly status: "pending" | "ready" | "unavailable"; readonly reason?: string }

const NAME = "orca-verify-827";
const UNIT = `${NAME}.service`;
const LABEL = `io.orca-board.${NAME}`;
const HOME: Readonly<Record<Platform, string>> = { linux: "/home/orca-verify", darwin: "/Users/orca-verify" };
const SERVICE_FILE: Readonly<Record<Platform, string>> = { linux: `${HOME.linux}/.config/systemd/user/${UNIT}`, darwin: `${HOME.darwin}/Library/LaunchAgents/${LABEL}.plist` };
const SOURCE_NODE: Readonly<Record<Platform, string>> = { linux: "/usr/bin/node", darwin: "/opt/homebrew/bin/node" };
const SERVER_ENTRY = "/srv/orca-verify/server/index.js";
const INSTALL_ROOT = "/tmp/fake-install";
const VERSIONED_NODE = `${INSTALL_ROOT}/versions/0.1.0/bin/node`;
const ISO_ENV: Env = { ORCA_LANG: "en", ORCA_HOME: "/tmp/orca-verify-827-home" };
const SOURCE_ENV: Env = { ...ISO_ENV, ORCA_SERVER_ENTRY: SERVER_ENTRY };
const MANAGED_ENV: Env = { ORCA_LANG: "en", ORCA_INSTALL_ROOT: INSTALL_ROOT, ORCA_BOARD_DIST_DIR: `${INSTALL_ROOT}/current/app/apps/board/dist` };
const OLD_PID = 3_999_917;
const CJK = /[\u4e00-\u9fff]/u;
const LIVENESS_METHOD = /alive|exist|running/iu;
const OK: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
const out = (stdout: string): CommandExecResult => ({ ...OK, stdout });
const fail = (exitCode: number, stderr: string): CommandExecResult => ({ ...OK, exitCode, stderr });
const UNIT_STUB = `[Service]\nExecStart="${SOURCE_NODE.linux}" "${SERVER_ENTRY}"\n`;
const PLIST_STUB = `<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string></dict></plist>\n`;

interface FakeHostOptions {
  readonly platform: Platform;
  readonly execPath?: string;
  readonly guiDomain?: boolean;
  readonly running?: boolean;
  readonly preinstalled?: boolean;
  readonly treeRoot?: string;
  /** macOS：bootout 之后旧 PID 还要被探测到「活着」几次才退出；0 表示随 bootout 立即退出。 */
  readonly oldPidChecksBeforeExit?: number;
  /** Linux：stop 之后状态查询还要报 deactivating 几次才变 inactive。 */
  readonly deactivatingPolls?: number;
  readonly tailscale?: readonly TailscaleSnapshot[];
}

let killInterceptor: ((pid: number, signal: string | number | undefined) => boolean | null) | null = null;
beforeEach(() => {
  const realKill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    const answer = killInterceptor?.(pid, signal) ?? null;
    if (answer === null) return realKill(pid, signal);
    if (!answer) throw Object.assign(new Error(`kill ESRCH ${String(pid)}`), { code: "ESRCH" });
    return true;
  });
});
afterEach(() => {
  killInterceptor = null;
  vi.restoreAllMocks();
});

interface FakeHostState { checks: number; lastAlive: boolean | null; stateQueries: number; lastState: string }

class FakeServiceHost {
  readonly files = new Map<string, string>();
  readonly commands: string[] = [];
  /** 旧 PID 在停服后被探测的次数、最后一次回答；Linux 停服后状态查询次数、最后一次 ActiveState。 */
  readonly state: FakeHostState = { checks: 0, lastAlive: null, stateQueries: 0, lastState: "" };
  readonly adapter: ServicePlatformAdapter;
  private readonly opts: FakeHostOptions;
  private readonly known = new Set<number>([OLD_PID]);
  private readonly alive = new Set<number>();
  private up: boolean;
  private stopped = false;
  private pid: number;
  private nextPid = OLD_PID + 1;
  private probes = 0;
  private now = 1_700_000_000_000;

  constructor(opts: FakeHostOptions) {
    this.opts = opts;
    this.up = opts.running === true;
    this.pid = this.up ? OLD_PID : 0;
    if (this.up) this.alive.add(OLD_PID);
    if (opts.preinstalled === true) this.files.set(SERVICE_FILE[opts.platform], opts.platform === "linux" ? UNIT_STUB : PLIST_STUB);
    killInterceptor = (pid, signal) => (this.known.has(pid) ? (signal === 0 ? this.checkAlive(pid) : this.alive.has(pid)) : null);
    this.adapter = this.withLivenessMethods(this.buildAdapter());
  }

  private checkAlive(pid: number): boolean {
    if (!this.known.has(pid)) return false;
    if (this.stopped && pid === OLD_PID) {
      this.state.checks += 1;
      if (this.opts.platform === "darwin" && this.state.checks > (this.opts.oldPidChecksBeforeExit ?? 0)) this.alive.delete(pid);
    }
    this.state.lastAlive = this.alive.has(pid);
    return this.state.lastAlive;
  }

  private start(): void {
    if (this.up) this.alive.delete(this.pid);
    this.pid = this.nextPid;
    this.nextPid += 1;
    this.known.add(this.pid);
    this.alive.add(this.pid);
    this.up = true;
    this.stopped = false;
    this.probes = 0;
  }

  private stop(): void {
    if (!this.up) return;
    this.up = false;
    this.stopped = true;
    if (this.opts.platform === "darwin" && (this.opts.oldPidChecksBeforeExit ?? 0) === 0) this.alive.delete(this.pid);
  }

  private linuxState(): { readonly active: string; readonly sub: string; readonly pid: number } {
    if (this.up) return { active: "active", sub: "running", pid: this.pid };
    if (!this.stopped) return { active: "inactive", sub: "dead", pid: 0 };
    this.state.stateQueries += 1;
    if (this.state.stateQueries <= (this.opts.deactivatingPolls ?? 0)) return { active: "deactivating", sub: "stop-sigterm", pid: OLD_PID };
    this.alive.delete(OLD_PID);
    return { active: "inactive", sub: "dead", pid: 0 };
  }

  private systemctl(args: readonly string[]): CommandExecResult {
    const sub = args.find((a) => !a.startsWith("-")) ?? "";
    if (sub === "show" || sub === "is-active") {
      const st = this.linuxState();
      this.state.lastState = st.active;
      if (sub === "is-active") return { ...out(`${st.active}\n`), exitCode: st.active === "active" ? 0 : 3 };
      return out(`LoadState=loaded\nActiveState=${st.active}\nSubState=${st.sub}\nMainPID=${String(st.pid)}\nUnitFileState=enabled\nExecMainStatus=0\n`);
    }
    if (sub === "start" || sub === "restart") this.start();
    if (sub === "stop" || (sub === "disable" && args.includes("--now"))) this.stop();
    return OK;
  }

  private launchctl(args: readonly string[]): CommandExecResult {
    const [sub, target = ""] = args;
    if (sub === "print" && target === "gui/501") return this.opts.guiDomain === false ? fail(113, "Could not find domain for port identifier") : out("domain ok\n");
    if (sub === "print" && target === "user/501") return out("domain ok\n");
    if (sub === "print") return this.up ? out(`\tstate = running\n\tpid = ${String(this.pid)}\n`) : fail(113, "Could not find service in domain");
    if (sub === "bootout") this.stop();
    if (sub === "bootstrap" || sub === "kickstart") this.start();
    return OK;
  }

  private processProbe(name: string, args: readonly string[]): CommandExecResult {
    const pid = args.map((a) => Number.parseInt(a.replace(/^-p/u, ""), 10)).find((n) => this.known.has(n));
    const joined = args.join(" ");
    const signalZero = name === "ps" || args.includes("-0") || joined.includes("-s 0");
    const up = pid !== undefined && (signalZero ? this.checkAlive(pid) : this.alive.has(pid));
    if (!up) return fail(1, `${name}: ${String(pid)}: No such process`);
    return out(name === "kill" ? "" : `${joined.includes("stat") ? "S" : String(pid)}\n`);
  }

  private runCommand(bin: string, args: readonly string[]): CommandExecResult {
    this.commands.push(`${bin} ${args.join(" ")}`);
    const name = bin.split("/").pop() ?? bin;
    if (name === "systemctl") return this.systemctl(args);
    if (name === "launchctl") return this.launchctl(args);
    if (name === "kill" || name === "ps") return this.processProbe(name, args);
    return name === "loginctl" ? out("Linger=yes\n") : OK;
  }

  private health(): Promise<Response> {
    if (!this.up) return Promise.reject(new Error("ECONNREFUSED"));
    const seq = this.opts.tailscale ?? [];
    const tailscaleHost = seq[Math.min(this.probes, seq.length - 1)];
    this.probes += 1;
    const body = { ok: true, shuttingDown: false, contractVersion: "verify-827", pid: this.pid, startedAt: "2026-12-18T00:00:00.000Z", ...(tailscaleHost !== undefined ? { tailscaleHost } : {}) };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  }

  private buildAdapter(): ServicePlatformAdapter {
    const { platform, treeRoot } = this.opts;
    const inTree = (p: string): boolean => treeRoot !== undefined && (p === treeRoot || p.startsWith(`${treeRoot}/`));
    return {
      platform,
      execPath: this.opts.execPath ?? SOURCE_NODE[platform],
      getUid: () => 501,
      runCommand: (bin, args) => Promise.resolve(this.runCommand(bin, args)),
      writeFileAtomic: (p, content) => { this.files.set(p, content); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(this.files.get(p) ?? null),
      removeFileIfExists: (p) => Promise.resolve(this.files.delete(p)),
      fileExists: (p) => Promise.resolve(this.files.has(p) || p === SERVER_ENTRY || inTree(p)),
      fetchImpl: () => this.health(),
      sleep: (ms) => { this.now += ms; return Promise.resolve(); },
      nowMs: () => this.now,
    };
  }

  private withLivenessMethods(base: ServicePlatformAdapter): ServicePlatformAdapter {
    const isExtra = (prop: string | symbol): boolean => typeof prop === "string" && !(prop in base) && LIVENESS_METHOD.test(prop);
    return new Proxy(base, {
      get: (target, prop, receiver): unknown => {
        if (isExtra(prop)) return (pid: unknown) => this.checkAlive(Number(pid));
        const value: unknown = Reflect.get(target, prop, receiver);
        return value;
      },
      has: (target, prop) => prop in target || isExtra(prop),
    });
  }
}

const createFakeHost = (opts: FakeHostOptions): FakeServiceHost => new FakeServiceHost(opts);

async function runService(host: FakeServiceHost, args: readonly string[], env: Env): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const homeDir = HOME[host.adapter.platform === "linux" ? "linux" : "darwin"];
  const deps = createDefaultCliDeps({
    env, homeDir, realHomeDir: homeDir,
    writeStdout: (t) => { stdout += t; },
    writeStderr: (t) => { stderr += t; },
    readFileOutcome: () => Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" }),
    serviceAdapter: host.adapter,
  });
  const exitCode = await runOrcaCli(["service", ...args], deps);
  return { exitCode, stdout, stderr };
}

const InstallOutputSchema = z.looseObject({ domain: z.string().nullable(), serviceFile: z.string(), envFile: z.string().nullable(), hints: z.array(z.string()) });

interface InstalledDefinition { readonly domain: string | null; readonly service: string; readonly envText: string; readonly serviceEnv: Env }

async function installAndRead(opts: FakeHostOptions & { readonly env: Env }): Promise<InstalledDefinition> {
  const host = createFakeHost(opts);
  const res = await runService(host, ["install", "--name", NAME], opts.env);
  expect(res.exitCode, res.stderr).toBe(CLI_EXIT_CODES.OK);
  const installed = parseJson(res.stdout, InstallOutputSchema);
  const service = host.files.get(installed.serviceFile) ?? "";
  const envText = installed.envFile !== null ? (host.files.get(installed.envFile) ?? "") : "";
  const serviceEnv = opts.platform === "linux" ? parseSystemdEnvFile(envText) : parseLaunchdPlistEnvironment(service);
  return { domain: installed.domain, service, envText, serviceEnv };
}

const AC1_PROGRAM: Readonly<Record<Platform, RegExp>> = {
  linux: /^ExecStart="?\/tmp\/fake-install\/current\/bin\/node"? +"?\/tmp\/fake-install\/current\/app\/apps\/server\/src\/index\.ts"?$/mu,
  darwin: /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/tmp\/fake-install\/current\/bin\/node<\/string>\s*<string>\/tmp\/fake-install\/current\/app\/apps\/server\/src\/index\.ts<\/string>\s*<\/array>/u,
};

it.each(["linux", "darwin"] as const)("AC1（%s）：ORCA_INSTALL_ROOT 托管安装下 orca service install 的 unit / plist 只写 current 稳定 node 与入口路径，服务定义与环境不含 versions/0.1.0、带 ORCA_INSTALL_ROOT、不写指向 current 的 ORCA_BOARD_DIST_DIR；无托管根时保持原行为", async (platform) => {
  const plain = await installAndRead({ platform, env: SOURCE_ENV });
  expect(plain.service).toContain(SOURCE_NODE[platform]);
  expect(plain.service).toContain(SERVER_ENTRY);
  expect(plain.serviceEnv).not.toHaveProperty("ORCA_INSTALL_ROOT");

  const managed = await installAndRead({ platform, env: MANAGED_ENV, execPath: VERSIONED_NODE, treeRoot: INSTALL_ROOT });
  expect(managed.service).toMatch(AC1_PROGRAM[platform]);
  expect(`${managed.service}\n${managed.envText}`).not.toContain("versions/0.1.0");
  expect(managed.serviceEnv).toHaveProperty("ORCA_INSTALL_ROOT", INSTALL_ROOT);
  expect(managed.serviceEnv["ORCA_BOARD_DIST_DIR"] ?? "").not.toContain(`${INSTALL_ROOT}/current`);
});

it("AC2：macOS 只能回落 user/<uid> 时 plist 写 LimitLoadToSessionType=Background；探测到 gui/<uid> 时会话类型既不是 Background 也不是数组", async () => {
  const fallback = await installAndRead({ platform: "darwin", env: SOURCE_ENV, guiDomain: false });
  expect(fallback.domain).toBe("user/501");
  expect(fallback.service).toMatch(/<key>LimitLoadToSessionType<\/key>\s*<string>Background<\/string>/u);

  const desktop = await installAndRead({ platform: "darwin", env: SOURCE_ENV, guiDomain: true });
  expect(desktop.domain).toBe("gui/501");
  const sessionType = /<key>LimitLoadToSessionType<\/key>\s*(<array>[\s\S]*?<\/array>|<string>[^<]*<\/string>)/u.exec(desktop.service)?.[1] ?? "";
  expect(sessionType).not.toMatch(/<array>|Background/u);
});

it("AC3（macOS）：bootout 立即返回 0、launchctl print 立刻消失，但旧 PID 两次轮询后才退出时，orca service stop 等到旧 PID 确认退出才返回成功", async () => {
  const host = createFakeHost({ platform: "darwin", running: true, preinstalled: true, oldPidChecksBeforeExit: 2 });
  const res = await runService(host, ["stop", "--name", NAME], ISO_ENV);
  expect(res.exitCode, res.stderr).toBe(CLI_EXIT_CODES.OK);
  expect(host.commands).toContain(`launchctl bootout gui/501/${LABEL}`);
  expect(host.state.checks).toBeGreaterThanOrEqual(3);
  expect(host.state.lastAlive).toBe(false);
});

it("AC3（macOS）：旧 PID 一直不退直到超时，orca service stop 返回非 0 的明确失败", async () => {
  const host = createFakeHost({ platform: "darwin", running: true, preinstalled: true, oldPidChecksBeforeExit: Number.POSITIVE_INFINITY });
  const res = await runService(host, ["stop", "--name", NAME], ISO_ENV);
  expect(host.commands).toContain(`launchctl bootout gui/501/${LABEL}`);
  expect(host.state.checks).toBeGreaterThanOrEqual(2);
  expect(host.state.lastAlive).toBe(true);
  expect(res.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  expect(res.stderr.trim()).not.toBe("");
});

it("AC3（Linux）：systemctl --user stop 后 ActiveState 先 deactivating 再 inactive 且 MainPID 归 0，orca service stop 轮询到真正停止才返回成功", async () => {
  expect(parseServiceCommandArgs(["stop", "--name", NAME])).toMatchObject({ ok: true, help: false, action: "stop" });
  const host = createFakeHost({ platform: "linux", running: true, preinstalled: true, deactivatingPolls: 2 });
  const res = await runService(host, ["stop", "--name", NAME], ISO_ENV);
  expect(res.exitCode, res.stderr).toBe(CLI_EXIT_CODES.OK);
  expect(host.commands).toContain(`systemctl --user stop ${UNIT}`);
  expect(host.state.stateQueries).toBeGreaterThanOrEqual(3);
  expect(host.state.lastState).toBe("inactive");
});

const TAILSCALE_HINT_KEYS = [
  CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_UNAVAILABLE,
  CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_INSTALLED,
  CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_RUNNING,
  CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_INVALID_JSON,
  CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_MISSING_DNS_NAME,
] as const;
const ALL_TAILSCALE_HINTS = new Set((["zh-CN", "en"] as const).flatMap((lang) => TAILSCALE_HINT_KEYS.map((key) => createI18nCliTranslator(lang)(key))));

async function restartHints(platform: Platform, lang: Lang, settled: TailscaleSnapshot): Promise<readonly string[]> {
  const host = createFakeHost({ platform, running: true, preinstalled: true, tailscale: [{ status: "pending" }, settled] });
  const res = await runService(host, ["restart", "--name", NAME], { ...ISO_ENV, ORCA_LANG: lang });
  expect(res.exitCode, res.stderr).toBe(CLI_EXIT_CODES.OK);
  return parseJson(res.stdout, InstallOutputSchema).hints;
}

it.each(["linux", "darwin"] as const)("AC4（%s）：orca service restart 后 /health 先 pending 再落定 unavailable 时 hints 带与 install 一致的中英文提示；落定 ready 时没有该提示", async (platform) => {
  const expected = new Map<Lang, string>();
  for (const lang of ["zh-CN", "en"] as const) {
    const hint = createI18nCliTranslator(lang)(CLI_DETAIL_I18N_KEYS.SERVICE_HINT_TAILSCALE_NOT_INSTALLED);
    expected.set(lang, hint);
    expect(await restartHints(platform, lang, { status: "unavailable", reason: "not_installed" })).toContain(hint);
    const readyHints = await restartHints(platform, lang, { status: "ready" });
    expect(readyHints.filter((h) => ALL_TAILSCALE_HINTS.has(h))).toEqual([]);
  }
  expect(CJK.test(expected.get("zh-CN") ?? "")).toBe(true);
  expect(CJK.test(expected.get("en") ?? "x")).toBe(false);
});

it("AC4：orca service --help 的中英文帮助都列出 stop", async () => {
  for (const lang of ["zh-CN", "en"] as const) {
    const res = await runService(createFakeHost({ platform: "linux" }), ["--help"], { ORCA_LANG: lang });
    expect(res.exitCode, res.stderr).toBe(CLI_EXIT_CODES.OK);
    expect(res.stdout).toMatch(/\bstop\b/u);
  }
});

// 验收测试（缺陷回归）：真后台上，目标设备预检没过时，单独查设备和起角色两条路的返回、花名册等共享文档、后台日志里，
// 都找不到命令的原始输出和异常原文（ADR 0032 §3.7）；起角色前同步交办人原话、撤销设备时清掉远端快照，同样逐步查。
// 说明写得清不清楚由 apps/server/src/service/work-groups/device-check-privacy.test.ts 查，这里只查这几条路有没有漏。
//
// 几条共用一个后台：把远端设备上预检用到的命令一起弄坏，依次换三种坏法。邮箱、用户名、路径全是编的。
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrExecResult } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { SETTLE, call, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { REMOTE, REMOTE_ID, createSpawnHarness, spawn, workerBody, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private/notes.toml /Users/raw-owner/Library";
const RAW_TRACES = ["raw-text", "raw-owner@example.com", "/home/raw-owner", "/Users/raw-owner", "raw-owner"];
const PREFLIGHT_BINS = new Set(["hc", "which", "cat", "gitleaks", "test", "gh", "node", "pnpm", "uname", "id", "loginctl"]);
const ALL_IDS = ["hc_version", "leak_guard_shims", "gitleaks", "private_words", "gh_auth", "runtime", "keeps_running_after_logout"];

interface Mode {
  readonly name: string;
  readonly answer: () => Promise<HerdrExecResult>;
  /** 这种坏法下没过的检查项（gh 登录、node、pnpm 只看退出码，stdout 乱不影响）。 */
  readonly failed: readonly string[];
}

const MODES: readonly Mode[] = [
  { name: "退非 0", failed: ALL_IDS, answer: () => Promise.resolve(fakeHcExecResult({ code: 73, stderr: `${RAW}\n` })) },
  { name: "抛异常", failed: ALL_IDS, answer: () => Promise.reject(new Error(`connect failed: ${RAW}`)) },
  {
    name: "stdout 是乱文字", failed: ALL_IDS.filter((id) => id !== "gh_auth" && id !== "runtime"),
    answer: () => Promise.resolve(fakeHcExecResult({ stdout: `${RAW}\n` })),
  },
];

let harness: SpawnHarness;
let server: RunningServer;
let groupId = "";
let broken: Mode | null = null;
/** 预检在目标设备上的第一条命令是 hc --version。起角色在它之前还要同步原话，也跑 uname，那一步要放过去才走得到预检。 */
let preflightStarted = false;
/** 原话同步里要弄坏的那一步，以及这次请求里它依次做过的步骤。 */
let syncBreak: { readonly at: number; readonly mode: Mode } | null = null;
let syncOps: string[] = [];
let snapshotDir = "";

/** 假的 tailscale，回「没在运行」：写明了路径，后台就不会去找这台机器上真的 Tailscale。 */
function writeFakeTailscale(root: string): { readonly bin: string; readonly calls: () => string } {
  const bin = join(root, "fake-tailscale");
  const callsFile = join(root, "fake-tailscale-calls.log");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${callsFile}'\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8") : "") };
}

/** 记下同步的这一步；轮到要弄坏的那步时返回坏法。 */
function syncStep(op: string): Mode | null {
  syncOps.push(op);
  return syncBreak?.at === syncOps.length - 1 ? syncBreak.mode : null;
}

function isSyncCommand(argv: readonly string[]): boolean {
  return argv[0] === "printenv" || (argv[0] === "uname" && !preflightStarted) || argv.some((arg) => arg.includes("hub-quote-snapshot"));
}

/** 同步时写文件没有退出码，坏了就是抛异常；乱文字对写文件没有意义，照常写。 */
function breakableDispatch(real: HerdrDispatchPort): HerdrDispatchPort {
  return {
    ...real,
    writeFile: async (params) => {
      const mode = params.path.includes("hub-quote-snapshot") ? syncStep("file.write") : null;
      if (mode !== null && mode.failed === ALL_IDS) throw new Error(`file.write failed: ${RAW}`);
      if (real.writeFile === undefined) throw new Error("fake core has no file.write");
      return real.writeFile(params);
    },
  };
}

function breakableClient(real: HerdrClientPort): HerdrClientPort {
  return {
    ...real,
    execOnMachine: (params) => {
      const bin = basename(params.argv[0] ?? "");
      if (params.machineName === REMOTE && isSyncCommand(params.argv)) {
        if (bin === "mkdir") snapshotDir = params.argv.at(-1) ?? "";
        return syncStep(bin)?.answer() ?? real.execOnMachine(params);
      }
      if (bin === "hc" && params.onLocalCore !== true) preflightStarted = true;
      if (broken === null || params.onLocalCore === true || params.machineName !== REMOTE) return real.execOnMachine(params);
      return preflightStarted && PREFLIGHT_BINS.has(bin) ? broken.answer() : real.execOnMachine(params);
    },
  };
}

beforeAll(async () => {
  harness = await createSpawnHarness();
  const home = join(harness.root, "home");
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  writeFileSync(join(home, "config", "orchestration.toml"), [
    "[ai_programs.agy]", 'model_check_command = ["agy", "models", "--plain"]',
    "[[account_bindings]]", `machine_id = "${REMOTE_ID}"`, 'account_alias = "agy-helium"', 'adapter = "agy_swap"', 'account_ref = "1"', "",
  ].join("\n"), "utf8");
  const tailscale = writeFakeTailscale(harness.root);
  server = await startServer({
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale.bin }, homeDir: home },
    herdrClient: breakableClient(harness.spawn.client),
    herdrDispatch: breakableDispatch(harness.spawn.dispatch),
  });
  await vi.waitFor(() => { expect(tailscale.calls(), "后台找的是假的 tailscale，不是这台机器上真的").toContain("status --json"); }, SETTLE);
  ({ groupId } = await startGroup(server));
});

afterAll(async () => {
  await server.stop();
  await runCleanups();
});

const tracesIn = (text: string): readonly string[] => RAW_TRACES.filter((trace) => text.includes(trace));

/** 花名册、收件箱、名额等全部共享文档，连同每一次写入的内容。 */
function sharedDocs(): string {
  return JSON.stringify([[...harness.core.docs], harness.core.docSets]);
}

function backendLogs(): string {
  const dir = server.config.paths.logDir;
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl")).map((file) => readFileSync(join(dir, file), "utf8")).join("");
}

/** 共享文档和后台日志里找到的原文；先确认查的确实是这个组、这个后台。 */
function storedLeaks(): { readonly docs: readonly string[]; readonly logs: readonly string[] } {
  const docs = sharedDocs();
  const logs = backendLogs();
  expect(docs).toContain(groupId);
  expect(logs).toContain("server_started");
  return { docs: tracesIn(docs), logs: tracesIn(logs) };
}

/** 三种坏法各请求一次，记下状态码、没点到名的检查项，以及返回、共享文档、日志里找到的原文。 */
async function collectLeaks(request: () => Promise<ApiResult>): Promise<Readonly<Record<string, unknown>>> {
  const seen: Record<string, unknown> = {};
  for (const mode of MODES) {
    broken = mode;
    preflightStarted = false;
    const res = await request().finally(() => { broken = null; });
    seen[mode.name] = { status: res.status, notNamed: mode.failed.filter((id) => !res.text.includes(id)), leaked: tracesIn(res.text) };
  }
  return { ...seen, ...storedLeaks() };
}

function nothingLeaked(status: number): Readonly<Record<string, unknown>> {
  return { ...Object.fromEntries(MODES.map((mode) => [mode.name, { status, notNamed: [], leaked: [] }])), docs: [], logs: [] };
}

/** 每次都从「远端还没有快照」开始，把第 0、1、2……步依次用三种坏法弄坏，直到没有下一步；返回带出原文的那些和弄坏过的步骤数。 */
async function breakEachSyncStep(request: () => Promise<string>, reset: () => Promise<unknown>): Promise<{ readonly leaked: string[]; readonly steps: number }> {
  const leaked: string[] = [];
  for (let at = 0; ; at += 1) {
    for (const mode of MODES) {
      await reset();
      syncBreak = { at, mode };
      syncOps = [];
      preflightStarted = false;
      const text = await request().finally(() => { syncBreak = null; });
      if (syncOps.length <= at) return { leaked, steps: at };
      if (tracesIn(text).length > 0) leaked.push(`第 ${String(at)} 步 ${syncOps[at] ?? ""} ${mode.name}`);
    }
  }
}

it("单独查设备：预检没过时，返回、花名册和后台日志都不带原始输出", async () => {
  const seen = await collectLeaks(() => call(server, "POST", `/work-groups/devices/${REMOTE}/check`, {}));
  expect(seen).toEqual(nothingLeaked(200));
});

it("起角色：预检没过被拒时，返回、花名册和后台日志都不带原始输出，也没起终端", async () => {
  const seen = await collectLeaks(() => spawn(server, groupId, workerBody()));
  expect(harness.spawn.runs).toEqual([]);
  expect(seen).toEqual(nothingLeaked(400));
});

it("起角色：同步交办人原话的任何一步坏了，返回、花名册和后台日志都不带原始输出，也没起终端", async () => {
  // 有的坏法同步照样算成，会接着走到预检；让 hc 版本过旧，每次都在起终端之前被拒。
  harness.spawn.devices.profile(REMOTE).hcVersion = "hc 0.1.20";
  const wipe = (): Promise<unknown> =>
    snapshotDir === "" ? Promise.resolve() : harness.spawn.client.execOnMachine({ machineName: REMOTE, argv: ["rm", "-rf", "--", snapshotDir], timeoutSeconds: 5 });
  const { leaked, steps } = await breakEachSyncStep(async () => {
    const res = await spawn(server, groupId, workerBody());
    expect(res.status, res.text).toBe(400);
    return res.text;
  }, wipe);
  expect(steps, "首次同步至少有这么多步").toBeGreaterThanOrEqual(15);
  expect(harness.spawn.runs).toEqual([]);
  expect({ leaked, ...storedLeaks() }).toEqual({ leaked: [], docs: [], logs: [] });
});

it("撤销设备：清远端快照的任何一步坏了，返回和后台日志都不带原始输出", async () => {
  const { leaked, steps } = await breakEachSyncStep(
    async () => JSON.stringify(await server.workGroupService.removeMachineQuoteSnapshot(REMOTE)), () => Promise.resolve(),
  );
  expect(steps).toBeGreaterThanOrEqual(3);
  expect(backendLogs()).toContain("work_group_quote_snapshot_remove_failed");
  expect({ leaked, ...storedLeaks() }).toEqual({ leaked: [], docs: [], logs: [] });
});

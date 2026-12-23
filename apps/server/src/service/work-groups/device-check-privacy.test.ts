// 验收测试（缺陷回归）：派活前的设备预检没过、或起角色前同步交办人原话没成时，返回里不带命令的原始输出、
// 异常原文、设备上的实际路径和登录用户名，但仍说得清是哪一项（哪一步）、为什么、怎么修；过不过的判断不变。
// 依据 ADR 0032 §3.7。
//
// 纯内存：假设备复用 work-groups-855 的 FakeDevices（按真机命令应答），这里只把其中一条命令换成坏的应答。
// 「起角色」的拒派说明就是 formatPreflightRefusalMessage 的结果，所以每条都连它一起查；真后台的两条路在
// apps/server/src/testing/work-group-device-check-privacy.integration.test.ts。
// 原话同步复用 work-groups-874 的假远端：先记下正常同步依次做的每一步，再逐步弄坏。
//
// 约定：没过的项在 message 里、同步没成时在 reason 里写退出码（如 exit code 1）或原因码（小写下划线词，如 call_failed），具体字样不限。
// 邮箱、用户名、路径全是编的。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { describe, expect, it, vi } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "../../adapters/herdr-types.ts";
import { FakeDevices } from "../../testing/work-groups-855-device-test-fixture.ts";
import { FakeFleet } from "../../testing/work-groups-874-fleet-test-fixture.ts";
import { MiB, makeSnap } from "../../testing/work-groups-874-test-fixture.ts";
import { removeMachineQuoteSnapshotWithLog } from "../work-group-cleanup.ts";
import type { DeviceCheckItem, DevicePreflightResult } from "../work-group-device-check.ts";
import { formatPreflightRefusalMessage, runControllerDevicePreflight } from "../work-group-preflight-expected.ts";
import { createWorkGroupQuoteSync, type WorkGroupQuoteSync, type WorkGroupQuoteSyncDeps } from "../work-group-quote-sync.ts";
import { createNoopLogger } from "../../adapters/logger.ts";

const TARGET = "box2";
/** 坏掉的命令吐出来的原文，不该出现在返回里。开头的标记要短：JSON 解析报错只截原文的前十来个字符。 */
const RAW = "raw-text raw-owner@example.com /home/raw-owner/private/notes.toml /Users/raw-owner/Library";
const RAW_TRACES = ["raw-text", "raw-owner@example.com", "/home/raw-owner", "/Users/raw-owner", "raw-owner"];
/** 假设备上替身的安装位置，换到编的家目录下，用来查实际路径有没有带出来。 */
const FIXTURE_SHIMS = "/opt/orca-shims";
const HOME_SHIMS = "/home/path-owner/.local/share/orca-shims";
const PATH_TRACES = ["/home/path-owner", "path-owner"];
/** 设备上真实的登录用户名（id -un 的正常输出）。 */
const LOGIN_USER = "login-owner";

type Reply = FakeHcExecOutput | Error;
interface Break {
  readonly on: "controller" | "target";
  readonly command: RegExp;
  /** 参数是这条命令本来会吐的 stdout。 */
  readonly reply: (realStdout: string) => Reply;
}

function linuxReply(argv: readonly string[]): FakeHcExecOutput | null {
  if (argv[0] === "uname") return { stdout: "Linux\n" };
  if (argv[0] === "id") return { stdout: `${LOGIN_USER}\n` };
  if (argv[0] !== "loginctl") return null;
  return argv[2] === LOGIN_USER ? { stdout: "Linger=yes\n" } : { code: 1, stderr: `Failed to look up user ${String(argv[2])}\n` };
}

function fakeClient(broken: Break | null): Pick<HerdrClientPort, "execOnMachine"> {
  const devices = new FakeDevices();
  const healthy = (params: RemoteExecParams): FakeHcExecOutput => {
    const argv = params.argv.map((arg) => arg.replaceAll(HOME_SHIMS, FIXTURE_SHIMS));
    const linux = linuxReply(argv);
    if (linux !== null) return linux;
    const real = devices.exec({ ...params, argv });
    return { code: real.code ?? null, stderr: real.stderr, stdout: real.stdout.toString("utf8").replaceAll(FIXTURE_SHIMS, HOME_SHIMS) };
  };
  return {
    execOnMachine: (params) => {
      const on = params.onLocalCore === true ? "controller" : "target";
      const out = healthy(params);
      if (broken?.on !== on || !broken.command.test(params.argv.join(" "))) return Promise.resolve(fakeHcExecResult(out));
      const reply = broken.reply(String(out.stdout ?? ""));
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(fakeHcExecResult(reply));
    },
  };
}

interface Outcome {
  readonly result: DevicePreflightResult;
  readonly verdict: { readonly ok: boolean; readonly failed: readonly string[] };
  readonly failed: readonly DeviceCheckItem[];
  /** 起角色被拒时回给调用方的说明。 */
  readonly refusal: string;
  /** 两条路会返回的全部文字。 */
  readonly text: string;
}

async function preflight(broken: Break | null): Promise<Outcome> {
  const result = await runControllerDevicePreflight(fakeClient(broken), TARGET);
  const failed = result.checks.filter((item) => item.status === "fail");
  const refusal = formatPreflightRefusalMessage(result);
  return { result, failed, refusal, verdict: { ok: result.ok, failed: failed.map((item) => item.id) }, text: `${JSON.stringify(result)}\n${refusal}` };
}

const tracesIn = (text: string, traces: readonly string[]): readonly string[] => traces.filter((trace) => text.includes(trace));

/** 写了退出码或原因码没有；设备名里有数字，先去掉。 */
function hasCode(message: string): boolean {
  const text = message.replaceAll(TARGET, "");
  return /(?:\bexit|\bcode|退出码)\D{0,12}\d+/iu.test(text) || /\b[a-z]+(?:_[a-z0-9]+)+\b/u.test(text);
}

/** 没过的项还缺什么；检查项编号本身也是下划线词，先去掉再找原因码。 */
function missingExplanation(item: DeviceCheckItem, refusal: string): readonly string[] {
  const fix = item.fix?.trim() ?? "";
  return [
    ...(hasCode(item.message.replaceAll(item.id, "")) ? [] : [`${item.id} 没写原因码或退出码：${item.message}`]),
    ...(fix.length > 0 ? [] : [`${item.id} 没写怎么修`]),
    ...(refusal.includes(item.id) && refusal.includes(fix) ? [] : [`拒派说明里没有 ${item.id} 或它的修法：${refusal}`]),
  ];
}

interface Probe {
  readonly name: string;
  readonly id: DeviceCheckItem["id"];
  readonly on?: Break["on"];
  readonly command: RegExp;
  /** 退出码为 0、stdout 却是乱文字时，这一项原来过不过。 */
  readonly garbagePasses?: true;
  /** 开头像样、后面夹着原文的 stdout；过不过与纯乱文字相同。 */
  readonly mixed?: string;
}

const PROBES: readonly Probe[] = [
  { name: "主控机 hc --version", id: "hc_version", on: "controller", command: /^hc --version$/u },
  { name: "目标设备 hc --version", id: "hc_version", command: /^hc --version$/u },
  { name: "which git", id: "leak_guard_shims", command: /^which git$/u },
  { name: "which gh", id: "leak_guard_shims", command: /^which gh$/u },
  { name: "读 git 替身", id: "leak_guard_shims", command: /^cat .*\/bin\/git$/u },
  { name: "读 gh 替身", id: "leak_guard_shims", command: /^cat .*\/bin\/gh$/u },
  { name: "读替身快照 manifest.json", id: "leak_guard_shims", command: /^cat .*\/manifest\.json$/u, mixed: JSON.stringify({ version: RAW }) },
  { name: "gitleaks version", id: "gitleaks", command: /gitleaks version$/u, mixed: `8.30.1 ${RAW}` },
  { name: "私人词配置 test -r", id: "private_words", command: /^test -r /u, garbagePasses: true },
  { name: "gh auth status", id: "gh_auth", command: /^gh auth status$/u, garbagePasses: true },
  { name: "node --version", id: "runtime", command: /^node --version$/u, garbagePasses: true, mixed: `v22.12.0 ${RAW}` },
  { name: "pnpm --version", id: "runtime", command: /^pnpm --version$/u, garbagePasses: true, mixed: `10.0.0 ${RAW}` },
  { name: "uname -s", id: "keeps_running_after_logout", command: /^uname -s$/u, mixed: `Linux ${RAW}` },
  { name: "id -un", id: "keeps_running_after_logout", command: /^id -un$/u, mixed: `${LOGIN_USER} ${RAW}` },
  { name: "loginctl 查 Linger", id: "keeps_running_after_logout", command: /^loginctl show-user /u, mixed: `Linger=no ${RAW}` },
];

interface RawCase {
  readonly title: string;
  readonly broken: Break;
  readonly failed: readonly DeviceCheckItem["id"][];
}

const RAW_CASES: readonly RawCase[] = PROBES.flatMap((probe) => {
  const make = (how: string, reply: Reply, failed: RawCase["failed"]): RawCase => ({
    title: `${probe.name} ${how}`, broken: { on: probe.on ?? "target", command: probe.command, reply: () => reply }, failed,
  });
  const onGarbage = probe.garbagePasses === true ? [] : [probe.id];
  return [
    make("退非 0，stderr 带原文", { code: 73, stderr: `${RAW}\n` }, [probe.id]),
    make("调用抛异常，异常里带原文", new Error(`connect failed: ${RAW}`), [probe.id]),
    make("stdout 是乱文字", { stdout: `${RAW}\n` }, onGarbage),
    ...(probe.mixed !== undefined ? [make("stdout 开头像样、后面夹着原文", { stdout: `${probe.mixed}\n` }, onGarbage)] : []),
  ];
});

const exitsOne = (): Reply => ({ code: 1 });
const PATH_CASES: readonly RawCase[] = [
  { title: "读不到 git 替身", failed: ["leak_guard_shims"], broken: { on: "target", command: /^cat .*\/bin\/git$/u, reply: exitsOne } },
  {
    title: "git 不是替身，是原生程序", failed: ["leak_guard_shims"],
    broken: { on: "target", command: /^cat .*\/bin\/git$/u, reply: () => ({ stdout: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]) }) },
  },
  {
    title: "git 替身缺摘要", failed: ["leak_guard_shims"],
    broken: { on: "target", command: /^cat .*\/bin\/git$/u, reply: (real) => ({ stdout: real.replace(/^ORCA_BOARD_SHIM_DIGEST=.*$/mu, "") }) },
  },
  {
    title: "git 替身缺 .mjs 入口", failed: ["leak_guard_shims"],
    broken: { on: "target", command: /^cat .*\/bin\/git$/u, reply: (real) => ({ stdout: real.replace(/^exec .*$/mu, "") }) },
  },
  { title: "替身快照没有 manifest.json", failed: ["leak_guard_shims"], broken: { on: "target", command: /\/manifest\.json$/u, reply: exitsOne } },
  { title: "gitleaks 超时", failed: ["gitleaks"], broken: { on: "target", command: /gitleaks version$/u, reply: () => ({ timedOut: true }) } },
  { title: "私人词配置不可读", failed: ["private_words"], broken: { on: "target", command: /^test -r /u, reply: exitsOne } },
];

it("对照：设备都正常时全部通过（下面每条只换坏一条命令）", async () => {
  const { verdict, result } = await preflight(null);
  expect(verdict).toEqual({ ok: true, failed: [] });
  expect(result.checks.find((item) => item.id === "keeps_running_after_logout")?.status).toBe("pass");
  expect(result.machine).not.toBe(LOCAL_MACHINE_CODE);
});

describe("预检返回不带命令的原始输出和异常原文", () => {
  it.each(RAW_CASES)("$title", async ({ broken, failed }) => {
    const outcome = await preflight(broken);
    expect(outcome.verdict, "过不过的判断不变").toEqual({ ok: failed.length === 0, failed });
    expect(tracesIn(outcome.text, RAW_TRACES), `返回里带出了原文：${outcome.text}`).toEqual([]);
    expect(outcome.failed.flatMap((item) => missingExplanation(item, outcome.refusal))).toEqual([]);
  });
});

describe("预检没过时，返回不带设备上的实际路径", () => {
  it.each(PATH_CASES)("$title", async ({ broken, failed }) => {
    const outcome = await preflight(broken);
    expect(outcome.verdict, "过不过的判断不变").toEqual({ ok: false, failed });
    expect(tracesIn(outcome.text, PATH_TRACES), `返回里带出了路径：${outcome.text}`).toEqual([]);
    expect(outcome.failed.flatMap((item) => missingExplanation(item, outcome.refusal))).toEqual([]);
  });
});

describe("预检的说明和修法不带设备的登录用户名", () => {
  const LINGER = /^loginctl show-user /u;
  it.each<{ readonly title: string; readonly command: RegExp; readonly reply: Reply; readonly failed: DeviceCheckItem["id"] }>([
    { title: "没开 linger", command: LINGER, reply: { stdout: "Linger=no\n" }, failed: "keeps_running_after_logout" },
    { title: "查 linger 退非 0", command: LINGER, reply: { code: 1 }, failed: "keeps_running_after_logout" },
    { title: "查 linger 抛异常", command: LINGER, reply: new Error("spawn failed"), failed: "keeps_running_after_logout" },
    { title: "linger 开着，别的项没过", command: /^gh auth status$/u, reply: { code: 1 }, failed: "gh_auth" },
  ])("$title", async ({ command, reply, failed }) => {
    const { verdict, text, failed: items } = await preflight({ on: "target", command, reply: () => reply });
    expect(verdict).toEqual({ ok: false, failed: [failed] });
    expect(tracesIn(text, [LOGIN_USER]), `返回里带出了用户名：${text}`).toEqual([]);
    const fix = items[0]?.fix ?? "";
    // 不写用户名时 loginctl 默认就是当前用户，所以 `loginctl enable-linger` 单独写也能跑；占位符不行。
    const runnable = /loginctl enable-linger(?: "?\$(?:\((?:id -un|whoami)\)|\{?USER\}?)"?)?(?:`|$)/u;
    expect(failed === "gh_auth" || runnable.test(fix), `修法不能照抄就跑：${fix}`).toBe(true);
  });
});

type Way = "退非 0，原文在 stderr" | "退非 0，原文在 stdout" | "抛异常" | "stdout 是乱文字";
const EXITS: readonly Way[] = ["退非 0，原文在 stderr", "退非 0，原文在 stdout"];
const GARBAGE: Way = "stdout 是乱文字";
const WAYS: readonly Way[] = [...EXITS, "抛异常", GARBAGE];

/** 同步要用的端口；第 `at` 步照 `way` 弄坏，其余照常做。`ops` 按先后记下每一步。 */
function syncPorts(fleet: FakeFleet, at: number, way: Way): { readonly client: WorkGroupQuoteSyncDeps["client"]; readonly dispatch: WorkGroupQuoteSyncDeps["dispatch"]; readonly ops: string[] } {
  const ops: string[] = [];
  const hit = (label: string): boolean => ops.push(label) - 1 === at;
  /** 文件读写没有退出码，坏了就是抛异常；乱文字只对读有意义。 */
  const fileOp = async <T>(label: string, real: () => Promise<T>, garbled: (value: T) => T): Promise<T> => {
    if (!hit(label)) return real();
    if (way !== GARBAGE) throw new Error(`${label} failed: ${RAW}`);
    return garbled(await real());
  };
  return {
    ops,
    client: {
      listMachines: () => fleet.client.listMachines(),
      execOnMachine: async (params) => {
        if (!hit(params.argv[0] ?? "")) return fleet.client.execOnMachine(params);
        if (way === "抛异常") throw new Error(`connect failed: ${RAW}`);
        if (way !== GARBAGE) return fakeHcExecResult({ code: 73, [way === EXITS[0] ? "stderr" : "stdout"]: RAW });
        return fakeHcExecResult({ code: (await fleet.client.execOnMachine(params)).code ?? null, stdout: RAW });
      },
      readFile: (params) => fileOp("file.read", () => fleet.client.readFile(params), (value) => ({ ...value, text: RAW })),
    },
    dispatch: { writeFile: (params) => fileOp("file.write", () => fleet.dispatch.writeFile(params), (value) => value) },
  };
}

/** 每一步：记下的名字、说明里认得出这一步的词、弄坏了同步照样算成的那几种坏法。 */
type Step = readonly [op: string, named: RegExp, stillOk?: readonly Way[]];
const TO_DIR: readonly Step[] = [
  ["printenv", /HOME|printenv/u], ["uname", /uname|\bOS\b/u], ["mkdir", /mkdir/u, [GARBAGE]], ["chmod", /chmod/u, [GARBAGE]], ["stat", /stat|mode/u],
];
const PUT_META: readonly Step[] = [
  ["file.write", /writ/iu, [GARBAGE]], ["chmod", /chmod/u, [GARBAGE]], ["stat", /stat|mode/u], ["mv", /\bmv\b/u, [GARBAGE]], ["stat", /stat|mode/u],
];
const PUT_SNAPSHOT: readonly Step[] = [
  ["chmod", /chmod/u, [GARBAGE]], ["stat", /stat|mode/u], ["sha256sum", /sha/iu], ["mv", /\bmv\b/u, [GARBAGE]], ["stat", /stat|mode/u], ["sha256sum", /sha/iu],
];
const FIND_META: Step = ["test", /\btest\b|meta/u, [GARBAGE]];
const WRITE: Step = ["file.write", /writ/iu, [GARBAGE]];

interface SyncCase {
  readonly name: string;
  readonly steps: readonly Step[];
  readonly bytes?: number;
  /** 只弄坏这几步，其余步骤别的情形已经查过；不写就是每一步。 */
  readonly only?: readonly number[];
  /** 弄坏之前先正常同步过一次。 */
  readonly synced?: true;
  readonly act?: (sync: WorkGroupQuoteSync) => ReturnType<WorkGroupQuoteSync["ensureMachineQuoteSnapshot"]>;
}

const SYNC_CASES: readonly SyncCase[] = [
  { name: "首次同步", steps: [...TO_DIR, FIND_META, WRITE, ...PUT_SNAPSHOT, ...PUT_META] },
  {
    name: "快照大于一片", bytes: 9 * MiB, only: [7, 8, 9],
    steps: [...TO_DIR, FIND_META, WRITE, WRITE, ["sh", /assemble|\bsh\b/u, [GARBAGE]], ["rm", /\brm\b/u, WAYS], ...PUT_SNAPSHOT, ...PUT_META],
  },
  {
    name: "远端已有同一份", synced: true,
    steps: [
      ...TO_DIR, FIND_META, ["file.read", /read/iu, [GARBAGE]], ["test", /\btest\b|snapshot/u, [...EXITS, GARBAGE]],
      ["stat", /stat|mode/u, [...EXITS, GARBAGE]], ["sha256sum", /sha/iu, [...EXITS, GARBAGE]], ...PUT_META,
    ],
  },
  {
    name: "清掉远端快照", synced: true, act: (sync) => sync.removeMachineQuoteSnapshot(TARGET),
    steps: [["printenv", /HOME|printenv/u], ["uname", /uname|\bOS\b/u], ["rm", /\brm\b|remov/u, [GARBAGE]], ["test", /\btest\b|exists/u, [GARBAGE]]],
  },
];

async function runSync(syncCase: SyncCase, at: number, way: Way, patch: Partial<WorkGroupQuoteSyncDeps> = {}) {
  const fleet = new FakeFleet({ [TARGET]: { os: "Linux" } });
  const snap = makeSnap(1, syncCase.bytes);
  const { ops, ...ports } = syncPorts(fleet, at, way);
  const deps: WorkGroupQuoteSyncDeps = {
    ...ports, exportSnapshot: () => Promise.resolve({ snapshotSha256: snap.sha, data: snap.data }),
    listActiveMemberMachines: () => Promise.resolve([TARGET]), now: () => 1_766_000_000_000, ...patch,
  };
  if (syncCase.synced) await createWorkGroupQuoteSync({ ...deps, client: fleet.client, dispatch: fleet.dispatch }).ensureMachineQuoteSnapshot(TARGET);
  const outcome = await (syncCase.act ?? ((sync) => sync.ensureMachineQuoteSnapshot(TARGET)))(createWorkGroupQuoteSync(deps));
  return { ok: outcome.ok, reason: outcome.ok ? "" : outcome.reason, ops };
}

/** 假远端的家目录是 /home/orca-<设备名>。 */
const SYNC_TRACES = [...RAW_TRACES, `/home/orca-${TARGET}`];

describe.each(SYNC_CASES)("原话同步没成时，原因不带原文和实际路径：$name", (syncCase) => {
  it("对照：正常时就是依次做这些步骤，一步不漏", async () => {
    const { ok, ops } = await runSync(syncCase, -1, GARBAGE);
    expect({ ok, ops }).toEqual({ ok: true, ops: syncCase.steps.map(([op]) => op) });
  });

  const broken = syncCase.steps.map(([op, named, stillOk = []], at) => ({ op, named, stillOk, at }));
  it.each(broken.filter(({ at }) => syncCase.only?.includes(at) ?? true))("第 $at 步 $op 坏了", async ({ named, stillOk, at }) => {
    const runs = await Promise.all(WAYS.map(async (way) => ({ way, ...(await runSync(syncCase, at, way)) })));
    expect(runs.filter((run) => run.ok).map((run) => run.way), "同步成不成功的判断不变").toEqual(WAYS.filter((way) => stillOk.includes(way)));
    expect(runs.filter((run) => tracesIn(run.reason, SYNC_TRACES).length > 0).map((run) => `${run.way}：${run.reason}`), "原因里带出了原文").toEqual([]);
    const unclear = runs.filter((run) => !run.ok && !(named.test(run.reason) && hasCode(run.reason)));
    expect(unclear.map((run) => `${run.way}：${run.reason}`), "看不出是哪一步，或没写退出码、原因码").toEqual([]);
  });
});

describe("原话同步的其他出口也不带原文", () => {
  const first: SyncCase = { name: "首次同步", steps: [] };
  const boom = (): Promise<never> => Promise.reject(new Error(`ENOENT: ${RAW}`));
  const fleetClient = { ...syncPorts(new FakeFleet({ [TARGET]: {} }), -1, GARBAGE).client, listMachines: boom };
  const heartbeat: SyncCase["act"] = (sync) => sync.sendHubHeartbeat();

  it.each<{ readonly title: string; readonly at?: number; readonly act?: SyncCase["act"]; readonly patch?: Partial<WorkGroupQuoteSyncDeps> }>([
    { title: "主控机导出快照失败", patch: { exportSnapshot: boom } },
    { title: "列设备失败", patch: { client: fleetClient } },
    { title: "清快照时列设备失败", patch: { client: fleetClient }, act: (sync) => sync.removeMachineQuoteSnapshot(TARGET) },
    { title: "心跳时远端命令失败", at: 2, act: heartbeat },
    { title: "心跳时读不到成员名单", patch: { listActiveMemberMachines: boom }, act: heartbeat },
  ])("$title", async ({ at = -1, act, patch }) => {
    const { ok, reason } = await runSync({ ...first, ...(act !== undefined ? { act } : {}) }, at, "抛异常", patch);
    expect(ok).toBe(false);
    expect(tracesIn(reason, SYNC_TRACES), reason).toEqual([]);
    expect(hasCode(reason), `没写原因码：${reason}`).toBe(true);
  });

  it("清快照的调用自己抛异常时，写进日志和返回的原因都不带原文", async () => {
    const logger = createNoopLogger();
    const warn = vi.spyOn(logger, "warn");
    const sync = { ...createWorkGroupQuoteSync({ client: fleetClient, dispatch: { writeFile: boom }, exportSnapshot: boom, listActiveMemberMachines: boom, now: () => 0 }), removeMachineQuoteSnapshot: boom };
    const outcome = await removeMachineQuoteSnapshotWithLog(sync, logger, TARGET);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(tracesIn(JSON.stringify([outcome, warn.mock.calls]), RAW_TRACES)).toEqual([]);
  });
});

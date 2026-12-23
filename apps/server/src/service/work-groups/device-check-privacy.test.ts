// 验收测试（缺陷回归）：派活前的设备预检没过时，返回里不带命令的原始输出、异常原文和设备上的实际路径，
// 但仍说得清是哪一项、为什么、怎么修；过不过的判断不变。依据 ADR 0032 §3.7。
//
// 纯内存：假设备复用 work-groups-855 的 FakeDevices（按真机命令应答），这里只把其中一条命令换成坏的应答。
// 「起角色」的拒派说明就是 formatPreflightRefusalMessage 的结果，所以每条都连它一起查；真后台的两条路在
// apps/server/src/testing/work-group-device-check-privacy.integration.test.ts。
//
// 约定：没过的项在 message 里写退出码（如 exit code 1）或原因码（小写下划线词，如 call_failed），具体字样不限。
// 邮箱、用户名、路径全是编的。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "../../adapters/herdr-types.ts";
import { FakeDevices } from "../../testing/work-groups-855-device-test-fixture.ts";
import type { DeviceCheckItem, DevicePreflightResult } from "../work-group-device-check.ts";
import { formatPreflightRefusalMessage, runControllerDevicePreflight } from "../work-group-preflight-expected.ts";

const TARGET = "box2";
/** 坏掉的命令吐出来的原文，不该出现在返回里。开头的标记要短：JSON 解析报错只截原文的前十来个字符。 */
const RAW = "raw-text raw-owner@example.com /home/raw-owner/private/notes.toml /Users/raw-owner/Library";
const RAW_TRACES = ["raw-text", "raw-owner@example.com", "/home/raw-owner", "/Users/raw-owner", "raw-owner"];
/** 假设备上替身的安装位置，换到编的家目录下，用来查实际路径有没有带出来。 */
const FIXTURE_SHIMS = "/opt/orca-shims";
const HOME_SHIMS = "/home/path-owner/.local/share/orca-shims";
const PATH_TRACES = ["/home/path-owner", "path-owner"];

type Reply = FakeHcExecOutput | Error;
interface Break {
  readonly on: "controller" | "target";
  readonly command: RegExp;
  /** 参数是这条命令本来会吐的 stdout。 */
  readonly reply: (realStdout: string) => Reply;
}

function linuxReply(argv: readonly string[]): FakeHcExecOutput | null {
  if (argv[0] === "uname") return { stdout: "Linux\n" };
  if (argv[0] !== "loginctl") return null;
  return argv[2] === "orca" ? { stdout: "Linger=yes\n" } : { code: 1, stderr: `Failed to look up user ${String(argv[2])}\n` };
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

/** 没过的项还缺什么；检查项编号本身也是下划线词，先去掉再找原因码。 */
function missingExplanation(item: DeviceCheckItem, refusal: string): readonly string[] {
  const message = item.message.replaceAll(item.id, "");
  const hasCode = /(?:\bexit|\bcode|退出码)\D{0,12}\d+/iu.test(message) || /\b[a-z]+(?:_[a-z0-9]+)+\b/u.test(message);
  const fix = item.fix?.trim() ?? "";
  return [
    ...(hasCode ? [] : [`${item.id} 没写原因码或退出码：${item.message}`]),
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
  { name: "id -un", id: "keeps_running_after_logout", command: /^id -un$/u, mixed: `orca ${RAW}` },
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

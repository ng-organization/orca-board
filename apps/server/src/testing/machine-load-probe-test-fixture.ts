// 假的远端电脑：把后台发来的探测命令在本机真跑一遍，读到的是假数据。脚本怎么给输出分段都行，测试不手写整段输出。
// 约定（照 ADR 0032 第 5.2 节）：脚本经 PATH 调 uname、nproc、sysctl -n <键>、cat，Linux 读的文件都写成 /proc/ 开头的路径。
// 这里用假的 uname / nproc / sysctl 顶掉真的，并把脚本里的 /proc/ 换成临时目录；读不到的那项，对应命令照真机那样报错退出。
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";

export interface FakeLoadHost {
  readonly os: "Linux" | "Darwin";
  /** `null`：读它的命令失败。 */
  readonly load1m: number | null;
  readonly cores: number | null;
  readonly availablePct: number | null;
  readonly pressure: "normal" | "warn" | "critical";
}

/** 32 核、每核 0.5、可用内存 57% 的空闲电脑。 */
export const IDLE_HOST: FakeLoadHost = { os: "Linux", load1m: 16, cores: 32, availablePct: 57, pressure: "normal" };

const MEM_TOTAL_KB = 64_000_000;
const PSI_SOME_AVG10 = { normal: "0.00", warn: "25.00", critical: "60.00" } as const;
const MACOS_PRESSURE_LEVEL = { normal: "1", warn: "2", critical: "4" } as const;

function writeCommand(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
}

function sysctlBody(host: FakeLoadHost): string {
  const answer = (value: string | number | null): string => (value === null ? "status=1" : `echo '${String(value)}'`);
  const load = host.load1m === null ? null : `{ ${host.load1m.toFixed(2)} 1.00 1.00 }`;
  return [
    "status=0",
    'for key in "$@"; do',
    '  case "$key" in',
    "    -*) ;;",
    `    vm.loadavg) ${answer(load)} ;;`,
    `    hw.ncpu) ${answer(host.cores)} ;;`,
    `    kern.memorystatus_level) ${answer(host.availablePct)} ;;`,
    `    kern.memorystatus_vm_pressure_level) ${answer(MACOS_PRESSURE_LEVEL[host.pressure])} ;;`,
    "    *) status=1 ;;",
    "  esac",
    "done",
    "exit $status",
  ].join("\n");
}

function writeProcFiles(proc: string, host: FakeLoadHost): void {
  mkdirSync(join(proc, "pressure"), { recursive: true });
  if (host.load1m !== null) writeFileSync(join(proc, "loadavg"), `${host.load1m.toFixed(2)} 1.00 1.00 3/900 4242\n`, "utf8");
  if (host.availablePct !== null) {
    const available = (MEM_TOTAL_KB / 100) * host.availablePct;
    writeFileSync(join(proc, "meminfo"), `MemTotal: ${String(MEM_TOTAL_KB)} kB\nMemFree: 1000 kB\nMemAvailable: ${String(available)} kB\n`, "utf8");
  }
  writeFileSync(join(proc, "pressure", "memory"), `some avg10=${PSI_SOME_AVG10[host.pressure]} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`, "utf8");
}

/** 在假电脑 `host` 上执行 `argv`，返回跟 `execOnMachine` 一样形状的结果。 */
export async function runLoadProbe(argv: readonly string[], host: FakeLoadHost): Promise<HerdrExecResult> {
  const root = mkdtempSync(join(tmpdir(), "orca-load-probe-"));
  try {
    const bin = join(root, "bin");
    const proc = join(root, "proc");
    mkdirSync(bin);
    writeProcFiles(proc, host);
    writeCommand(join(bin, "uname"), `echo ${host.os}`);
    writeCommand(join(bin, "nproc"), host.cores === null ? "exit 1" : `echo ${String(host.cores)}`);
    writeCommand(join(bin, "sysctl"), sysctlBody(host));
    const [command = "sh", ...rest] = argv;
    const args = rest.map((arg) => arg.replaceAll("/proc/", `${proc}/`));
    return await new Promise((resolve) => {
      execFile(command, args, { env: { PATH: `${bin}:/usr/bin:/bin` }, timeout: 5_000, encoding: "utf8" }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve(fakeHcExecResult({ code, stdout, stderr }));
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

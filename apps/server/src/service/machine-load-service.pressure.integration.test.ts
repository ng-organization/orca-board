// 远端 Linux 的内存压力读不出来时，别的项不能跟着丢（只读接口小单返工）。经 MachineLoadService 真跑探测脚本。
import { describe, expect, it } from "vitest";
import { IDLE_HOST, runLoadProbe, type FakeLoadHost } from "../testing/machine-load-probe-test-fixture.ts";
import { MachineLoadService } from "./machine-load-service.ts";

const REMOTE = { machineCode: "m2", machineName: "fake-remote-box", isLocal: false, connected: true } as const;
/** `/proc/pressure/memory` 在、读得开，但 `cat` 它报错（内核没开 PSI 时就是这样）。 */
const BROKEN_PRESSURE_CAT = 'cat() { case "$1" in */pressure/memory) return 1 ;; *) command cat "$@" ;; esac; }';

function probe(host: FakeLoadHost) {
  const service = new MachineLoadService({
    execOnMachine: (...call) => {
      const [shell = "sh", flag = "-c", script = ""] = call[1];
      return runLoadProbe([shell, flag, `${BROKEN_PRESSURE_CAT}\n${script}`], host);
    },
  });
  return service.probeMachine(REMOTE);
}

describe("远端内存压力的 cat 报错", () => {
  it("已读到的负载、核数、内存照实给", async () => {
    const snapshot = await probe(IDLE_HOST);
    expect(snapshot).toMatchObject({ status: "ok", loadAvg1m: 16, cpuCores: 32, loadPerCore: 0.5, memoryPressure: "normal" });
    expect(snapshot.availableMemoryPct).toBeCloseTo(57, 5);
  });

  it("可用内存也没读到时，内存压力报 unknown，不报 normal", async () => {
    expect(await probe({ ...IDLE_HOST, availablePct: null })).toMatchObject({
      status: "ok", loadAvg1m: 16, availableMemoryPct: null, memoryPressure: "unknown",
    });
  });
});

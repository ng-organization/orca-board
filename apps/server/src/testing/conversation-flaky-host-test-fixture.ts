// 能随时让「列进程」失败的假电脑：失败时抛的错跟真命令超时被杀时一样。
import type { LocalProcessProbe } from "../adapters/process-tree.ts";
import { FakeHost } from "./session-locate-cache-host-test-fixture.ts";

export class FlakyHost extends FakeHost {
  broken = false;
  override createProbe(): LocalProcessProbe {
    const probe = super.createProbe();
    return {
      ...probe,
      inspectLocalProcess: (pid) => this.inspectProcess(pid),
      listProcesses: (target) => (this.broken
        ? Promise.reject(Object.assign(new Error("Command failed: ps"), { killed: true, signal: "SIGTERM", code: null }))
        : probe.listProcesses(target)),
    };
  }
}

// 造一个系统不让收的子进程。被拒绝时照 Node 真实的做法：
// process.kill 直接抛错；child.kill 不抛，只发 error 事件、返回 false。
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { vi, type Mock, type MockInstance } from "vitest";

const FAKE_PID = 42_001;

function killError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`kill ${code}`), { code });
}

interface FakeChild extends EventEmitter {
  readonly pid: number;
  readonly exitCode: null;
  readonly signalCode: null;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly kill: () => boolean;
}

interface RefusedChild {
  readonly child: FakeChild;
  /** 单收子进程收成了就会被调用，不管走的是哪种收法。 */
  readonly killedAlone: Mock<() => void>;
  readonly killSpy: MockInstance<typeof process.kill>;
  readonly groupTarget: number;
}

/** 退出码 0、什么都没输出的子进程。 */
export function createFinishedChild(): FakeChild {
  const child = createChild(() => false);
  setImmediate(() => { child.emit("close", 0); });
  return child;
}

function createChild(kill: () => boolean): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid: FAKE_PID,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill,
  });
}

/** 收整组报 `group`；单收子进程时，`child` 是 "dies" 就收得掉，是 "refused" 就报 EPERM。 */
export function createRefusedChild(outcome: { readonly group: string; readonly child: "dies" | "refused" }): RefusedChild {
  const killedAlone = vi.fn<() => void>();
  const child: FakeChild = createChild(() => {
    if (outcome.child === "refused") {
      child.emit("error", killError("EPERM"));
      return false;
    }
    killedAlone();
    return true;
  });
  const realKill = process.kill.bind(process);
  const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === -FAKE_PID) throw killError(outcome.group);
    if (pid !== FAKE_PID) return realKill(pid, signal);
    if (outcome.child === "refused") throw killError("EPERM");
    killedAlone();
    return true;
  });
  return { child, killedAlone, killSpy, groupTarget: -FAKE_PID };
}

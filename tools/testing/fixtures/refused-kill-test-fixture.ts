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
  readonly killedAlone: Mock<() => void>;
  readonly killSpy: MockInstance<typeof process.kill>;
  readonly groupTarget: number;
}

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

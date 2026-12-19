import type { HerdrExecResult } from "./herdr-types.ts";

export interface FakeHcExecOutput {
  /** What the program wrote to stdout, as plain text or raw bytes. */
  readonly stdout?: string | Buffer;
  /** What the program wrote to stderr, as plain text or raw bytes. */
  readonly stderr?: string | Buffer;
  readonly code?: number | null;
  readonly truncated?: boolean;
  readonly timedOut?: boolean;
  readonly ms?: number;
}

export interface FakeHcExecWireResult {
  readonly code: number | null;
  readonly signal: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timed_out: boolean;
  readonly ms: number;
}

function toBytes(value: string | Buffer | undefined): Buffer {
  if (value === undefined) return Buffer.alloc(0);
  return Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, "utf8");
}

/**
 * Builds a `HerdrClientPort["execOnMachine"]` result in the port's decoded shape (`stdout` and `stderr` are `Buffer`s).
 * Fake `execOnMachine` implementations in tests must build their results here instead of spelling out exec result objects.
 */
export function fakeHcExecResult(output: FakeHcExecOutput = {}): HerdrExecResult {
  return {
    code: output.code === undefined ? 0 : output.code,
    signal: null,
    stdout: toBytes(output.stdout),
    stderr: toBytes(output.stderr),
    truncated: output.truncated === true,
    timed_out: output.timedOut === true,
    ms: output.ms ?? 1,
  };
}

/**
 * Builds a `machine.exec` JSON-RPC wire payload in the shape real herdr-core emits (`stdout` and `stderr` are base64).
 * Use this only for fake in-process `HerdrConnection`s or fake hc servers testing `HerdrClient` wire decoding.
 */
export function fakeHcExecWireResult(output: FakeHcExecOutput = {}): FakeHcExecWireResult {
  return {
    code: output.code === undefined ? 0 : output.code,
    signal: null,
    stdout: toBytes(output.stdout).toString("base64"),
    stderr: toBytes(output.stderr).toString("base64"),
    truncated: output.truncated === true,
    timed_out: output.timedOut === true,
    ms: output.ms ?? 1,
  };
}

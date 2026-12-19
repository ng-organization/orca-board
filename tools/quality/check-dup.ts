import { resolve } from "node:path";
import { runJscpd } from "jscpd";
import { runCliIfMain } from "./check-shared.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCAN_TARGETS = ["apps", "packages", "tools"] as const;

interface DupGate {
  readonly label: string;
  readonly configPath: string;
}

export interface DupRunnerResult {
  readonly status: number | null;
  readonly error?: Error | undefined;
}

export type DupRunner = (args: readonly string[], cwd: string) => DupRunnerResult;

export interface DupCheckIO {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

interface DupCheckSummary {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly failedGates: readonly string[];
}

export const DUP_GATES: readonly DupGate[] = [
  { label: "非测试代码", configPath: "tools/quality/jscpd.json" },
  { label: "测试文件", configPath: "tools/quality/jscpd-tests.json" },
];

function defaultRunJscpd(args: readonly string[], cwd: string): DupRunnerResult {
  const result = runJscpd(args, { cwd, stdio: "inherit" });
  return { status: result.status, error: result.error };
}

const DEFAULT_IO: DupCheckIO = {
  writeStdout: (text) => {
    process.stdout.write(text);
  },
  writeStderr: (text) => {
    process.stderr.write(text);
  },
};

function runDupGate(gate: DupGate, cwd: string, runner: DupRunner, io: DupCheckIO): boolean {
  const gateName = `${gate.label}（${gate.configPath}）`;
  io.writeStdout(`\n[check:dup] 开始检查：${gateName}\n`);
  const result = runner(["--config", gate.configPath, ...SCAN_TARGETS], cwd);
  if (result.error !== undefined) {
    io.writeStderr(`[check:dup] ${gateName}启动失败：${result.error.message}\n`);
    return false;
  }
  const status = result.status ?? 1;
  if (status !== 0) {
    io.writeStderr(`[check:dup] ${gateName}未通过（退出码 ${String(status)}）。\n`);
    return false;
  }
  io.writeStdout(`[check:dup] ${gateName}通过。\n`);
  return true;
}

export function runDupChecks(options?: {
  readonly cwd?: string;
  readonly runner?: DupRunner;
  readonly io?: DupCheckIO;
}): DupCheckSummary {
  const cwd = options?.cwd ?? REPO_ROOT;
  const runner = options?.runner ?? defaultRunJscpd;
  const io = options?.io ?? DEFAULT_IO;
  const failedGates: string[] = [];

  for (const gate of DUP_GATES) {
    if (!runDupGate(gate, cwd, runner, io)) {
      failedGates.push(`${gate.label}（${gate.configPath}）`);
    }
  }
  if (failedGates.length > 0) {
    io.writeStderr(`[check:dup] 检查未通过，失败道次：${failedGates.join("、")}。\n`);
    return { ok: false, exitCode: 1, failedGates };
  }
  return { ok: true, exitCode: 0, failedGates };
}

runCliIfMain(import.meta.url, "重复代码检查", () => {
  const summary = runDupChecks();
  if (!summary.ok) {
    process.exitCode = summary.exitCode;
  }
  return Promise.resolve();
});

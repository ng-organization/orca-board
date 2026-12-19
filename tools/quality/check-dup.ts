import { resolve } from "node:path";
import { runJscpd } from "jscpd";
import { runCliIfMain } from "./check-shared.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCAN_TARGETS = ["apps", "packages", "tools"] as const;

interface DupGate {
  readonly label: string;
  readonly configPath: string;
}

const DUP_GATES: readonly DupGate[] = [
  { label: "非测试代码", configPath: "tools/quality/jscpd.json" },
  { label: "测试文件", configPath: "tools/quality/jscpd-tests.json" },
];

function runDupGate(gate: DupGate, cwd: string): number {
  process.stdout.write(`\n[check:dup] 开始检查：${gate.label}（${gate.configPath}）\n`);
  const result = runJscpd(["--config", gate.configPath, ...SCAN_TARGETS], {
    cwd,
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    process.stderr.write(
      `[check:dup] ${gate.label}（${gate.configPath}）启动失败：${result.error.message}\n`,
    );
    return 1;
  }
  const status = result.status ?? 1;
  if (status !== 0) {
    process.stderr.write(
      `[check:dup] ${gate.label}（${gate.configPath}）未通过（退出码 ${String(status)}）。\n`,
    );
    return status;
  }
  process.stdout.write(`[check:dup] ${gate.label}（${gate.configPath}）通过。\n`);
  return 0;
}

function runDupChecks(cwd: string): void {
  const failedGates: string[] = [];
  for (const gate of DUP_GATES) {
    const status = runDupGate(gate, cwd);
    if (status !== 0) {
      failedGates.push(`${gate.label}（${gate.configPath}）`);
    }
  }
  if (failedGates.length > 0) {
    process.stderr.write(
      `[check:dup] 检查未通过，失败道次：${failedGates.join("、")}。\n`,
    );
    process.exitCode = 1;
  }
}

runCliIfMain(import.meta.url, "重复代码检查", () => {
  runDupChecks(REPO_ROOT);
  return Promise.resolve();
});

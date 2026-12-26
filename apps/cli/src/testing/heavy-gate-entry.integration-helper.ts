// 重命令排队门测试的子进程入口：走真实命令行路由跑 `orca heavy run`，只把量数、钟换成测试世界里给的假值；
// 门要等下一轮时经进程间通道告诉测试，测试回一声才往下走，所以轮询不靠真时间。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";

export const HEAVY_GATE_ENTRY = import.meta.filename;

const FakeLoadSchema = z.strictObject({
  fail: z.boolean(),
  loadPerCore: z.number(),
  availableMemoryPct: z.number(),
});
export type FakeLoad = z.infer<typeof FakeLoadSchema>;

const CPU_CORES = 8;

/** 停在这里，直到测试放行。没有通道（门里套着起的那一层）时永远停住，进程按未完成退出。 */
async function nextRound(): Promise<void> {
  const resumed = new Promise<void>((resolve) => {
    process.once("message", () => {
      resolve();
    });
  });
  process.send?.("waiting");
  await resumed;
}

async function runGate(world: string): Promise<void> {
  if (process.env["HEAVY_HELD"] === "1") await nextRound();
  const overrides = {
    env: process.env,
    heavyGate: {
      probeLoad: () => {
        const load = parseJson(readFileSync(join(world, "load.json"), "utf8"), FakeLoadSchema);
        if (load.fail) return Promise.reject(new Error("load probe failed"));
        return Promise.resolve({
          loadAvg1m: load.loadPerCore * CPU_CORES,
          cpuCores: CPU_CORES,
          loadPerCore: load.loadPerCore,
          availableMemoryPct: load.availableMemoryPct,
          memoryPressure: "normal" as const,
        });
      },
      nowMs: () => Date.now() + Number(readFileSync(join(world, "clock"), "utf8")),
      sleep: nextRound,
    },
  };
  process.exitCode = await runOrcaCli(process.argv.slice(2), createDefaultCliDeps(overrides));
  if (process.connected) process.disconnect?.();
}

if (process.argv[1] === HEAVY_GATE_ENTRY) {
  await runGate(process.env["HEAVY_WORLD"] ?? "");
}

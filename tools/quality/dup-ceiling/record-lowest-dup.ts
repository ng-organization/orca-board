// 主干工作流（.github/workflows/lowest-test-dup.yml）调的命令：量一遍主干的测试重复率，比记录低就更新记录。
import { resolve } from "node:path";
import { measureTestDup } from "../check-dup.ts";
import { runCliIfMain } from "../check-shared.ts";
import { refuseMeasurement, refuseToRecord } from "./dup-ceiling.ts";
import { writeLowestRecord } from "./lowest-record.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

async function runCli(): Promise<void> {
  const refusedRun = refuseToRecord({ eventName: process.env["GITHUB_EVENT_NAME"], ref: process.env["GITHUB_REF"] });
  if (refusedRun !== null) throw new Error(refusedRun);

  // 不看退出码：实测超过文件里的数也只是「不更低」，不许因此失败。
  const { measurement, status, error } = measureTestDup(REPO_ROOT);
  if (error !== undefined) throw error;
  if (measurement === undefined) throw new Error(`jscpd 没给出重复率（退出码 ${String(status)}）`);
  const refusedNumber = refuseMeasurement(measurement);
  if (refusedNumber !== null) throw new Error(refusedNumber);

  const { wrote, lowest } = await writeLowestRecord({ cwd: REPO_ROOT, percentage: measurement.percentage });
  const measured = `这次实测 ${String(measurement.percentage)}%`;
  process.stdout.write(
    wrote ? `${measured}，主干最低实测的记录已更新。\n` : `${measured}，不比记录里的 ${String(lowest)}% 低，记录不动。\n`,
  );
}

runCliIfMain(import.meta.url, "记主干最低测试重复率", runCli);

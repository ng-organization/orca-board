import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError } from "../check-shared.ts";

/** 实测最多比主干到过的最低高这么多个百分点。 */
export const DUP_CEILING_MARGIN = 0.5;

/** jscpd 报告里 statistics.total 的两个数。 */
export interface DupMeasurement {
  readonly percentage: number;
  readonly sources: number;
}

export type LowestDupReading =
  | { readonly ok: true; readonly percentage: number }
  | {
      readonly ok: false;
      readonly kind: "no-record" | "bad-content" | "unreachable" | "timeout";
      readonly reason: string;
    };

export interface DupCeilingInputs {
  readonly fileThreshold: number;
  readonly lowest: LowestDupReading;
}

const PercentageSchema = z.number().min(0).max(100);
const LowestRecordSchema = z.object({ percentage: PercentageSchema });

/** 真正用的上限：只会比文件里写的数更紧，不会更松。 */
export function resolveDupCeiling({ fileThreshold, lowest }: DupCeilingInputs): number {
  return lowest.ok ? Math.min(fileThreshold, lowest.percentage + DUP_CEILING_MARGIN) : fileThreshold;
}

export function explainDupCeiling(inputs: DupCeilingInputs): string {
  const ceiling = `上限 ${String(resolveDupCeiling(inputs))}%`;
  const fromFile = `文件里写的 ${String(inputs.fileThreshold)}%`;
  if (!inputs.lowest.ok) return `${ceiling}，用的是${fromFile}`;
  const fromMain = `主干到过的最低实测 ${String(inputs.lowest.percentage)}% + ${String(DUP_CEILING_MARGIN)}`;
  return `${ceiling}，取「${fromFile}」和「${fromMain}」里小的那个`;
}

export function parseLowestRecord(text: string): LowestDupReading {
  try {
    return { ok: true, percentage: parseJson(text, LowestRecordSchema).percentage };
  } catch (err: unknown) {
    return { ok: false, kind: "bad-content", reason: `记录的内容坏了：${formatUnknownError(err)}` };
  }
}

export function formatLowestRecord(percentage: number): string {
  return JSON.stringify({ percentage });
}

/** null 是准写，否则是不准写的原因。 */
export function refuseToRecord(params: {
  readonly eventName: string | undefined;
  readonly ref: string | undefined;
}): string | null {
  if (params.eventName === "push" && params.ref === "refs/heads/main") return null;
  const eventName = params.eventName ?? "没有";
  const ref = params.ref ?? "没有";
  return `只有推到 main 的运行才准写主干最低实测，这次的事件是 ${eventName}、引用是 ${ref}`;
}

/** null 是准写，否则是不准写的原因：量坏了的低数一旦写进去，全场都会被它卡红。 */
export function refuseMeasurement({ percentage, sources }: DupMeasurement): string | null {
  if (sources <= 0) return "一个测试文件都没扫到，量出来的数不能用";
  if (!PercentageSchema.safeParse(percentage).success) return `量出来的重复率不在 0–100 之间：${String(percentage)}`;
  return null;
}

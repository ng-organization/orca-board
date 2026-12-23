import { FINDING_KINDS, type Finding } from "./script-audit-judge.ts";

export interface AuditReportInput {
  readonly homeDir: string;
  readonly scriptCount: number;
  readonly findings: readonly Finding[];
  readonly errors: readonly string[];
  readonly hasPrevious: boolean;
  readonly damagedRecord: boolean;
}

/** 文件名、GitHub 的报错里可能带换行和控制字符，换掉才保得住一个脚本一行。 */
function toOneLine(text: string): string {
  return text.replace(/\p{Cc}/gu, "?");
}

export function shortenHome(path: string, homeDir: string): string {
  return path.startsWith(`${homeDir}/`) ? `~${path.slice(homeDir.length)}` : path;
}

function describePrevious(input: AuditReportInput): string {
  if (input.damagedRecord) return "没有上次记录（记录文件坏了），这次不比新旧。";
  return input.hasPrevious ? "跟上次每周检查比。" : "没有上次记录，这次不比新旧。";
}

function errorLines(errors: readonly string[]): readonly string[] {
  return errors.map((error) => `出错：${toOneLine(error)}`);
}

/** 完整结果：要处理的脚本每个一行，写路径和全部原因。 */
export function formatFullReport(input: AuditReportInput): readonly string[] {
  return [
    `本机脚本盘点：查了 ${String(input.scriptCount)} 个脚本，要处理 ${String(input.findings.length)} 个。${describePrevious(input)}`,
    ...input.findings.map(
      ({ path, reasons }) =>
        `- ${toOneLine(shortenHome(path, input.homeDir))}：${toOneLine(reasons.map((reason) => reason.text).join("，"))}`,
    ),
    ...errorLines(input.errors),
  ];
}

/** 推送时屏幕上那几句：各类几个，不逐个列。一个脚本有几个原因就在几类里各算一次。 */
export function formatSummary(input: AuditReportInput): readonly string[] {
  const counts = FINDING_KINDS.flatMap((kind) => {
    const count = input.findings.filter(({ reasons }) => reasons.some((reason) => reason.kind === kind)).length;
    return count === 0 ? [] : [`${kind} ${String(count)} 个`];
  });
  return [
    `每周本机脚本盘点：查了 ${String(input.scriptCount)} 个脚本，要处理 ${String(input.findings.length)} 个。${describePrevious(input)}`,
    ...(counts.length === 0 ? [] : [`${counts.join("，")}。`]),
    ...errorLines(input.errors),
  ];
}

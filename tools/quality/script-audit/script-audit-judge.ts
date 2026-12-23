import { formatUnknownError } from "../check-shared.ts";
import { scanLineForStopgaps } from "../check-stopgap.ts";
import type { IssueLookupOutcome } from "../stopgap-github.ts";
import type { ScriptAuditRecord, ScriptStamp } from "./script-audit-record.ts";
import type { ScannedScript } from "./script-audit-scan.ts";

export const FINDING_KINDS = ["没有记号", "新增", "改过", "已关闭", "不存在", "是 PR", "没核到"] as const;
type FindingKind = (typeof FINDING_KINDS)[number];

export type LookupIssue = (issueNumber: number) => Promise<IssueLookupOutcome>;

interface FindingReason {
  readonly kind: FindingKind;
  readonly text: string;
}

export interface Finding {
  readonly path: string;
  readonly reasons: readonly FindingReason[];
}

interface HeadMarks {
  readonly issueNumbers: readonly number[];
  readonly hasMalformed: boolean;
}

function readHeadMarks(script: ScannedScript): HeadMarks {
  const scans = script.headLines.map((line, index) => scanLineForStopgaps(script.path, index + 1, line));
  return {
    issueNumbers: [...new Set(scans.flatMap((scan) => scan.markers.map((marker) => marker.issueNumber)))],
    hasMalformed: scans.some((scan) => scan.violations.length > 0),
  };
}

function describeOutcome(issueNumber: number, outcome: IssueLookupOutcome): FindingReason | null {
  const issue = `#${String(issueNumber)}`;
  switch (outcome.kind) {
    case "open":
      return null;
    case "closed":
      return { kind: "已关闭", text: `${issue} 已关闭` };
    case "not_found":
      return { kind: "不存在", text: `${issue} 不存在` };
    case "pull_request":
      return { kind: "是 PR", text: `${issue} 是 PR` };
    case "error":
      return { kind: "没核到", text: `${issue} 没核到（${outcome.reason}）` };
  }
}

function describeChange(script: ScannedScript, previous: ScriptStamp): FindingReason | null {
  if (script.sha256 === previous.sha256) return null;
  const delta = script.lines - previous.lines;
  if (delta === 0) return { kind: "改过", text: "改过（行数没变）" };
  return { kind: "改过", text: `改过（${delta > 0 ? "多了" : "少了"} ${String(Math.abs(delta))} 行）` };
}

function describeMarks(
  marks: HeadMarks,
  outcomes: ReadonlyMap<number, IssueLookupOutcome>,
): readonly FindingReason[] {
  const reasons = marks.issueNumbers.flatMap((issueNumber) => {
    const reason = describeOutcome(issueNumber, outcomes.get(issueNumber) ?? { kind: "error", reason: "没有查询结果" });
    return reason === null ? [] : [reason];
  });
  if (marks.hasMalformed) return [{ kind: "没有记号", text: "没有记号（写了，但格式不对）" }, ...reasons];
  return marks.issueNumbers.length === 0 ? [{ kind: "没有记号", text: "没有记号" }] : reasons;
}

async function lookupOutcomes(
  marks: readonly HeadMarks[],
  lookupIssue: LookupIssue,
): Promise<ReadonlyMap<number, IssueLookupOutcome>> {
  const issueNumbers = [...new Set(marks.flatMap((entry) => entry.issueNumbers))];
  const outcomes = await Promise.all(
    issueNumbers.map((issueNumber) =>
      lookupIssue(issueNumber).catch(
        (err: unknown): IssueLookupOutcome => ({ kind: "error", reason: formatUnknownError(err) }),
      ),
    ),
  );
  return new Map(issueNumbers.flatMap((issueNumber, index) => {
    const outcome = outcomes[index];
    return outcome === undefined ? [] : [[issueNumber, outcome] as const];
  }));
}

/**
 * 挑出要处理的脚本：没有有效记号的，和上次每周检查以后改过的。
 * 新增只是附带说明：记号有效的新脚本不列。没有上次记录时不说新增、改过。
 */
export async function judgeScripts(
  scripts: readonly ScannedScript[],
  lastAudit: ScriptAuditRecord["lastAudit"],
  lookupIssue: LookupIssue,
): Promise<readonly Finding[]> {
  const judged = scripts.map((script) => ({ script, marks: readHeadMarks(script) }));
  const outcomes = await lookupOutcomes(judged.map((entry) => entry.marks), lookupIssue);
  const previousStamps = new Map(Object.entries(lastAudit?.scripts ?? {}));
  return judged.flatMap(({ script, marks }) => {
    const markReasons = describeMarks(marks, outcomes);
    const previous = previousStamps.get(script.path);
    const reasons: FindingReason[] = [...markReasons];
    if (previous !== undefined) {
      const change = describeChange(script, previous);
      if (change !== null) reasons.unshift(change);
    } else if (lastAudit !== null && markReasons.length > 0) {
      reasons.unshift({ kind: "新增", text: "新增" });
    }
    return reasons.length === 0 ? [] : [{ path: script.path, reasons }];
  });
}

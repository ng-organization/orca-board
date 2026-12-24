import {
  OwnerQuoteTooRepetitiveError,
  formatPathToken,
  type OwnerQuoteCheckResult,
  type PrePushAddedBlob,
  type PrePushAddedCommit,
  type PrePushAddedRef,
  type PrePushAddedTag,
} from "@orca-board/leak-scan";

export interface NumberedLine {
  readonly lineNumber: number;
  readonly text: string;
}

export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface GitPushAddedSubjects {
  readonly commits: readonly PrePushAddedCommit[];
  readonly tags: readonly PrePushAddedTag[];
  readonly blobs: readonly PrePushAddedBlob[];
  readonly refs: readonly PrePushAddedRef[];
}

export function isGitPushSubjectsEmpty(subjects: GitPushAddedSubjects): boolean {
  return (
    subjects.commits.length === 0 &&
    subjects.tags.length === 0 &&
    subjects.blobs.length === 0 &&
    subjects.refs.length === 0
  );
}

function splitContiguousGroups(lines: readonly NumberedLine[]): readonly (readonly NumberedLine[])[] {
  const groups: NumberedLine[][] = [];
  for (const line of lines) {
    const lastGroup = groups[groups.length - 1];
    const lastLine = lastGroup?.[lastGroup.length - 1];
    if (lastGroup !== undefined && lastLine !== undefined && line.lineNumber === lastLine.lineNumber + 1) {
      lastGroup.push(line);
    } else {
      groups.push([line]);
    }
  }
  return groups;
}

/**
 * 对带行号的新增行列表做原话定位：先整段查一次（干净文件 O(1) 跳过），
 * 命中后优先定位到精确单行，跨行折行时再退回到命中的连续行区间。
 */
export function findMatchedLineRanges(
  lines: readonly NumberedLine[],
  checkText: (text: string) => OwnerQuoteCheckResult,
): readonly LineRange[] {
  if (lines.length === 0) return [];
  const wholeText = lines.map((l) => l.text).join("\n");
  if (!checkText(wholeText).matched) return [];

  const singleLineHits: LineRange[] = [];
  for (const line of lines) {
    if (checkText(line.text).matched) {
      singleLineHits.push({ startLine: line.lineNumber, endLine: line.lineNumber });
    }
  }
  if (singleLineHits.length > 0) return singleLineHits;

  const groupHits: LineRange[] = [];
  for (const group of splitContiguousGroups(lines)) {
    const first = group[0];
    const last = group[group.length - 1];
    if (first === undefined || last === undefined) continue;
    if (checkText(group.map((l) => l.text).join("\n")).matched) {
      groupHits.push({ startLine: first.lineNumber, endLine: last.lineNumber });
    }
  }
  if (groupHits.length > 0) return groupHits;

  const first = lines[0];
  const last = lines[lines.length - 1];
  return first !== undefined && last !== undefined
    ? [{ startLine: first.lineNumber, endLine: last.lineNumber }]
    : [];
}

export function formatLineRangeLabel(range: LineRange): string {
  return range.startLine === range.endLine
    ? `第 ${String(range.startLine)} 行`
    : `第 ${String(range.startLine)}-${String(range.endLine)} 行`;
}

function formatSafeFileLabel(
  filePath: string,
  checkText: (text: string) => OwnerQuoteCheckResult,
): string {
  return checkText(filePath).matched ? `文件（${formatPathToken(filePath)}）` : `文件 ${filePath}`;
}

type CheckText = (text: string) => OwnerQuoteCheckResult;

/** Says which outgoing item was too repetitive to check. */
export function checkNamed<T>(name: () => string, run: () => T): T {
  try {
    return run();
  } catch (err: unknown) {
    if (err instanceof OwnerQuoteTooRepetitiveError) throw new OwnerQuoteTooRepetitiveError(name());
    throw err;
  }
}

function hasMessageHit(subject: PrePushAddedCommit | PrePushAddedTag, checkText: CheckText): boolean {
  const name = (): string => `${"tagName" in subject ? "附注标签" : "提交"} ${subject.shortSha} 的说明`;
  return [subject.message, ...(subject.otherMessages ?? [])]
    .some((text) => text.trim().length > 0 && checkNamed(name, () => checkText(text).matched));
}

function hasPersonHit(subject: PrePushAddedCommit | PrePushAddedTag, checkText: CheckText): boolean {
  return (subject.people ?? []).some((person) => checkText(person).matched);
}

function tagNames({ tagName, otherTagNames }: PrePushAddedTag): readonly string[] {
  return [tagName ?? "", ...(otherTagNames ?? [])].filter((name) => name.trim().length > 0);
}

function collectCommitQuoteFindings(
  commit: PrePushAddedCommit,
  checkText: (text: string) => OwnerQuoteCheckResult,
  findings: string[],
): void {
  if (hasMessageHit(commit, checkText)) findings.push(`- 提交 ${commit.shortSha} 的提交说明`);
  if (hasPersonHit(commit, checkText)) findings.push(`- 提交 ${commit.shortSha} 的作者或提交者（名字或邮箱）`);
  for (const addedPath of commit.addedPaths ?? []) {
    if (addedPath.trim().length > 0 && checkText(addedPath).matched) {
      findings.push(`- 提交 ${commit.shortSha} 的新增或重命名文件路径（${formatPathToken(addedPath)}）`);
    }
  }
  for (const file of commit.files) {
    const ranges = checkNamed(
      () => `提交 ${commit.shortSha}，${formatSafeFileLabel(file.path, checkText)}`,
      () => findMatchedLineRanges(file.addedLines, checkText),
    );
    if (ranges.length === 0) continue;
    const fileLabel = formatSafeFileLabel(file.path, checkText);
    for (const range of ranges) {
      findings.push(`- 提交 ${commit.shortSha}，${fileLabel} ${formatLineRangeLabel(range)}`);
    }
  }
}

function collectRefAndTagQuoteFindings(
  refs: readonly PrePushAddedRef[],
  tags: readonly PrePushAddedTag[],
  checkText: (text: string) => OwnerQuoteCheckResult,
  findings: string[],
): void {
  const matchedPushedTagNames = new Set<string>();
  for (const ref of refs) {
    if (ref.name.trim().length === 0 || !checkText(ref.name).matched) continue;
    if (ref.kind === "branch") {
      findings.push(`- 推送的目标分支名（${ref.refToken}）`);
    } else if (ref.kind === "tag") {
      matchedPushedTagNames.add(ref.name);
      findings.push(`- 推送的目标标签名（${ref.refToken}）`);
    } else {
      findings.push(`- 推送的目标引用名（${ref.refToken}）`);
    }
  }
  for (const tag of tags) {
    if (tagNames(tag).some((name) => !matchedPushedTagNames.has(name) && checkText(name).matched)) {
      findings.push(`- 附注标签 ${tag.shortSha}（${tag.refToken}）的标签名`);
    }
    if (hasMessageHit(tag, checkText)) findings.push(`- 附注标签 ${tag.shortSha}（${tag.refToken}）的说明`);
    if (hasPersonHit(tag, checkText)) {
      findings.push(`- 附注标签 ${tag.shortSha}（${tag.refToken}）的打标签的人（名字或邮箱）`);
    }
  }
}

function nameBlob(blob: PrePushAddedBlob, checkText: CheckText): string {
  const target = `对象 ${blob.shortSha}（${blob.refToken}）`;
  return blob.path === undefined ? target : `${target}，${formatSafeFileLabel(blob.path, checkText)}`;
}

function collectBlobQuoteFindings(
  blobs: readonly PrePushAddedBlob[],
  checkText: (text: string) => OwnerQuoteCheckResult,
  findings: string[],
): void {
  for (const blob of blobs) {
    const blobPath = blob.path;
    const pathHit = blobPath !== undefined && blobPath.trim().length > 0 && checkText(blobPath).matched;
    if (blobPath !== undefined && pathHit) {
      findings.push(`- 对象 ${blob.shortSha}（${blob.refToken}）的文件路径（${formatPathToken(blobPath)}）`);
    }
    const ranges = checkNamed(
      () => nameBlob(blob, checkText),
      () => findMatchedLineRanges(blob.lines, checkText),
    );
    for (const range of ranges) {
      const target =
        blobPath !== undefined
          ? `对象 ${blob.shortSha}（${blob.refToken}），${pathHit ? `文件（${formatPathToken(blobPath)}）` : `文件 ${blobPath}`}`
          : `对象 ${blob.shortSha}（${blob.refToken}）`;
      findings.push(`- ${target} ${formatLineRangeLabel(range)}`);
    }
  }
}

function commitHasQuoteHit(
  commit: PrePushAddedCommit,
  checkText: (text: string) => OwnerQuoteCheckResult,
): boolean {
  if (hasMessageHit(commit, checkText) || hasPersonHit(commit, checkText)) return true;
  if ((commit.addedPaths ?? []).some((p) => p.trim().length > 0 && checkText(p).matched)) {
    return true;
  }
  return commit.files.some(
    (file) => file.addedLines.length > 0 && checkNamed(
      () => `提交 ${commit.shortSha}，${formatSafeFileLabel(file.path, checkText)}`,
      () => checkText(file.addedLines.map((l) => l.text).join("\n")).matched,
    ),
  );
}

export function hasAnyGitAddedQuoteHit(
  subjects: GitPushAddedSubjects,
  checkText: (text: string) => OwnerQuoteCheckResult,
): boolean {
  return (
    subjects.refs.some((r) => r.name.trim().length > 0 && checkText(r.name).matched) ||
    subjects.commits.some((c) => commitHasQuoteHit(c, checkText)) ||
    subjects.tags.some(
      (tag) =>
        tagNames(tag).some((name) => checkText(name).matched) ||
        hasMessageHit(tag, checkText) ||
        hasPersonHit(tag, checkText),
    ) ||
    subjects.blobs.some(
      (b) =>
        (b.path !== undefined && b.path.trim().length > 0 && checkText(b.path).matched) ||
        (b.lines.length > 0 &&
          checkNamed(() => nameBlob(b, checkText), () => checkText(b.lines.map((l) => l.text).join("\n")).matched)),
    )
  );
}

export function collectGitPushQuoteFindings(
  subjects: GitPushAddedSubjects,
  checkText: (text: string) => OwnerQuoteCheckResult,
): readonly string[] {
  const findings: string[] = [];
  for (const commit of subjects.commits) collectCommitQuoteFindings(commit, checkText, findings);
  collectRefAndTagQuoteFindings(subjects.refs, subjects.tags, checkText, findings);
  collectBlobQuoteFindings(subjects.blobs, checkText, findings);
  return findings;
}

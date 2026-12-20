export type LineDiffKind = "context" | "removed" | "added";

export interface DiffLine {
  readonly kind: LineDiffKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

export interface LineDiffResult {
  readonly lines: readonly DiffLine[];
  readonly addedCount: number;
  readonly removedCount: number;
}

const MAX_LCS_MATRIX_CELLS = 200_000;

function splitLines(text: string): readonly string[] {
  if (text.length === 0) return [];
  const raw = text.replace(/\r\n/gu, "\n").split("\n");
  return raw.length > 0 && raw[raw.length - 1] === "" ? raw.slice(0, -1) : raw;
}

function findCommonPrefixLength(
  before: readonly string[],
  after: readonly string[],
): number {
  const limit = Math.min(before.length, after.length);
  let i = 0;
  while (i < limit && before[i] === after[i]) i += 1;
  return i;
}

function findCommonSuffixLength(
  before: readonly string[],
  after: readonly string[],
  prefixLen: number,
): number {
  const maxSuffix = Math.min(before.length, after.length) - prefixLen;
  let i = 0;
  while (
    i < maxSuffix &&
    before[before.length - 1 - i] === after[after.length - 1 - i]
  ) {
    i += 1;
  }
  return i;
}

function buildLcsTable(
  beforeMid: readonly string[],
  afterMid: readonly string[],
): Uint32Array {
  const m = beforeMid.length;
  const n = afterMid.length;
  const width = n + 1;
  const table = new Uint32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i -= 1) {
    const bLine = beforeMid[i];
    const rowOffset = i * width;
    const nextRowOffset = (i + 1) * width;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (bLine === afterMid[j]) {
        table[rowOffset + j] = (table[nextRowOffset + j + 1] ?? 0) + 1;
      } else {
        const down = table[nextRowOffset + j] ?? 0;
        const right = table[rowOffset + j + 1] ?? 0;
        table[rowOffset + j] = down >= right ? down : right;
      }
    }
  }
  return table;
}

function backtrackLcsDiff(
  beforeMid: readonly string[],
  afterMid: readonly string[],
  table: Uint32Array,
  oldBase: number,
  newBase: number,
): readonly DiffLine[] {
  const m = beforeMid.length;
  const n = afterMid.length;
  const width = n + 1;
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    const bLine = beforeMid[i];
    const aLine = afterMid[j];
    if (i < m && j < n && bLine === aLine && bLine !== undefined) {
      out.push({ kind: "context", oldLine: oldBase + i, newLine: newBase + j, text: bLine });
      i += 1;
      j += 1;
      continue;
    }
    const down = table[(i + 1) * width + j] ?? 0;
    const right = table[i * width + j + 1] ?? 0;
    if (i < m && (j >= n || down >= right)) {
      out.push({ kind: "removed", oldLine: oldBase + i, newLine: null, text: bLine ?? "" });
      i += 1;
    } else {
      out.push({ kind: "added", oldLine: null, newLine: newBase + j, text: aLine ?? "" });
      j += 1;
    }
  }
  return out;
}

function computeFallbackMiddleDiff(
  beforeMid: readonly string[],
  afterMid: readonly string[],
  oldBase: number,
  newBase: number,
): readonly DiffLine[] {
  const out: DiffLine[] = [];
  for (let i = 0; i < beforeMid.length; i += 1) {
    out.push({ kind: "removed", oldLine: oldBase + i, newLine: null, text: beforeMid[i] ?? "" });
  }
  for (let j = 0; j < afterMid.length; j += 1) {
    out.push({ kind: "added", oldLine: null, newLine: newBase + j, text: afterMid[j] ?? "" });
  }
  return out;
}

export function computeLineDiff(before: string, after: string): LineDiffResult {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const prefixLen = findCommonPrefixLength(beforeLines, afterLines);
  const suffixLen = findCommonSuffixLength(beforeLines, afterLines, prefixLen);

  const lines: DiffLine[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    lines.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: beforeLines[i] ?? "" });
  }

  const beforeMid = beforeLines.slice(prefixLen, beforeLines.length - suffixLen);
  const afterMid = afterLines.slice(prefixLen, afterLines.length - suffixLen);
  const middle =
    beforeMid.length * afterMid.length <= MAX_LCS_MATRIX_CELLS
      ? backtrackLcsDiff(
          beforeMid,
          afterMid,
          buildLcsTable(beforeMid, afterMid),
          prefixLen + 1,
          prefixLen + 1,
        )
      : computeFallbackMiddleDiff(beforeMid, afterMid, prefixLen + 1, prefixLen + 1);
  lines.push(...middle);

  const oldSuffixBase = beforeLines.length - suffixLen + 1;
  const newSuffixBase = afterLines.length - suffixLen + 1;
  for (let i = 0; i < suffixLen; i += 1) {
    lines.push({
      kind: "context",
      oldLine: oldSuffixBase + i,
      newLine: newSuffixBase + i,
      text: beforeLines[beforeLines.length - suffixLen + i] ?? "",
    });
  }

  let addedCount = 0;
  let removedCount = 0;
  for (const line of lines) {
    if (line.kind === "added") addedCount += 1;
    else if (line.kind === "removed") removedCount += 1;
  }
  return { lines, addedCount, removedCount };
}

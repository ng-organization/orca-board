import {
  GitTrackedFilesSchema,
  findBacktickCodeSpans,
  formatUnknownError,
  listGitTrackedFiles,
  readRepoTrackedFileText,
  runCliIfMain,
} from "./check-shared.ts";
import {
  AuthTokenSchema,
  GitHubIssueApiSchema,
  RepoSlugSchema,
  fetchGitHubIssueStatus,
  parseGitHubRepoSlug,
  resolveGitHubCredentialsAndRepo,
  type FetchLike,
  type IssueLookupOutcome,
  type RepoSlug,
} from "./stopgap-github.ts";

export {
  AuthTokenSchema,
  GitHubIssueApiSchema,
  GitTrackedFilesSchema,
  RepoSlugSchema,
  fetchGitHubIssueStatus,
  parseGitHubRepoSlug,
  type FetchLike,
  type IssueLookupOutcome,
  type RepoSlug,
};

const MARKER_KEYWORD = ["STOP", "GAP"].join("");
const ALLOWED_PLACEHOLDER = `${MARKER_KEYWORD}(#工单号)`;
const WORD_PATTERN = new RegExp(
  `(?<![A-Za-z])${MARKER_KEYWORD}(?![A-Za-z])`,
  "gi",
);

export interface StopgapMarker {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly issueNumber: number;
  readonly raw: string;
}

export interface StopgapViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface LineScanResult {
  readonly markers: readonly StopgapMarker[];
  readonly violations: readonly StopgapViolation[];
}

export interface StopgapCheckSource {
  readonly listTrackedFiles: () => Promise<readonly string[]>;
  readonly readTrackedFileText: (file: string) => Promise<string | null>;
  readonly resolveCredentialsAndRepo: () => Promise<{
    readonly repo: RepoSlug;
    readonly token: string;
  }>;
  readonly lookupIssue: (params: {
    readonly repo: RepoSlug;
    readonly token: string;
    readonly issueNumber: number;
  }) => Promise<IssueLookupOutcome>;
}

export interface StopgapCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly markerCount: number;
  readonly violations: readonly StopgapViolation[];
}

function extractPreviewSnippet(line: string, startIndex: number): string {
  const tail = line.slice(startIndex);
  const snippetMatch =
    /^[A-Za-z]+\s*(?:\([^)\r\n]*\)?|#[A-Za-z0-9_-]+)?/.exec(tail);
  const raw = snippetMatch?.[0] ?? tail.slice(0, 24);
  return raw.length > 40 ? `${raw.slice(0, 40)}...` : raw;
}

function classifyStopgapMatch(
  file: string,
  lineNumber: number,
  line: string,
  index: number,
  keyword: string,
): { readonly marker?: StopgapMarker; readonly violation?: StopgapViolation } {
  const rest = line.slice(index + keyword.length);
  if (keyword === MARKER_KEYWORD) {
    const issueMatch = /^\(#([1-9]\d*)\)/.exec(rest);
    const digits = issueMatch?.[1];
    if (issueMatch !== null && digits !== undefined) {
      const issueNumber = Number(digits);
      if (Number.isSafeInteger(issueNumber) && issueNumber > 0) {
        return {
          marker: {
            file,
            line: lineNumber,
            column: index + 1,
            issueNumber,
            raw: `${keyword}${issueMatch[0]}`,
          },
        };
      }
    }
    const snippet = extractPreviewSnippet(line, index);
    return {
      violation: {
        file,
        line: lineNumber,
        column: index + 1,
        message: `过渡做法记号 "${snippet}" 格式错误：出现 \`${MARKER_KEYWORD}\` 必须紧跟无空格与前导零的 (#正整数)，写成 \`${ALLOWED_PLACEHOLDER}\``,
      },
    };
  }
  if (/^\s*(?:\(|#\d)/.test(rest)) {
    const snippet = extractPreviewSnippet(line, index);
    return {
      violation: {
        file,
        line: lineNumber,
        column: index + 1,
        message: `过渡做法记号 "${snippet}" 大小写或格式错误：关键字必须全大写，写成 \`${ALLOWED_PLACEHOLDER}\``,
      },
    };
  }
  return {};
}

/**
 * 扫描单行文本中的过渡做法记号与格式违规（同一行可包含多个记号，逐个独立判定）。
 */
export function scanLineForStopgaps(
  file: string,
  lineNumber: number,
  line: string,
): LineScanResult {
  const allowedRanges = findBacktickCodeSpans(line).filter(
    (span) =>
      span.tickCount === 1 &&
      (span.content === MARKER_KEYWORD || span.content === ALLOWED_PLACEHOLDER),
  );
  const markers: StopgapMarker[] = [];
  const violations: StopgapViolation[] = [];

  for (const match of line.matchAll(WORD_PATTERN)) {
    const index = match.index;
    const keyword = match[0];
    const end = index + keyword.length;
    if (allowedRanges.some((r) => index >= r.start && end <= r.end)) {
      continue;
    }
    const result = classifyStopgapMatch(file, lineNumber, line, index, keyword);
    if (result.marker !== undefined) {
      markers.push(result.marker);
    }
    if (result.violation !== undefined) {
      violations.push(result.violation);
    }
  }
  return { markers, violations };
}

export function scanFileContent(file: string, content: string): LineScanResult {
  const lines = content.split(/\r?\n/);
  const markers: StopgapMarker[] = [];
  const violations: StopgapViolation[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line === undefined) continue;
    const lineResult = scanLineForStopgaps(file, idx + 1, line);
    markers.push(...lineResult.markers);
    violations.push(...lineResult.violations);
  }
  return { markers, violations };
}

function formatOutcomeViolation(
  marker: StopgapMarker,
  outcome: IssueLookupOutcome,
  repoLabel: string,
): StopgapViolation | null {
  const base = { file: marker.file, line: marker.line, column: marker.column };
  switch (outcome.kind) {
    case "open":
      return null;
    case "not_found":
      return { ...base, message: `${marker.raw} 指向的工单 #${String(marker.issueNumber)} 在 ${repoLabel} 中不存在` };
    case "pull_request":
      return { ...base, message: `${marker.raw} 指向的 #${String(marker.issueNumber)} 是 Pull Request（${outcome.title}）而非工单，请指向未关闭的工单` };
    case "closed":
      return { ...base, message: `${marker.raw} 指向的工单 #${String(marker.issueNumber)} 已关闭（${outcome.title}），请拆除过渡做法并删掉记号` };
    case "error":
      return { ...base, message: `无法向 GitHub 核对 ${marker.raw} 的工单状态：${outcome.reason}` };
  }
}

export async function verifyMarkersWithGitHub(
  markers: readonly StopgapMarker[],
  source: StopgapCheckSource,
): Promise<readonly StopgapViolation[]> {
  let credentials: { readonly repo: RepoSlug; readonly token: string };
  try {
    credentials = await source.resolveCredentialsAndRepo();
  } catch (err: unknown) {
    const reason = formatUnknownError(err);
    return markers.map((marker) => ({
      file: marker.file,
      line: marker.line,
      column: marker.column,
      message: `无法向 GitHub 核对 ${marker.raw} 的工单状态：${reason}`,
    }));
  }

  const uniqueIssueNumbers = [...new Set(markers.map((marker) => marker.issueNumber))];
  const entries = await Promise.all(
    uniqueIssueNumbers.map(async (issueNumber) => ({
      issueNumber,
      outcome: await source.lookupIssue({
        repo: credentials.repo,
        token: credentials.token,
        issueNumber,
      }),
    })),
  );
  const outcomeMap = new Map<number, IssueLookupOutcome>(
    entries.map((entry) => [entry.issueNumber, entry.outcome]),
  );

  const repoLabel = `${credentials.repo.owner}/${credentials.repo.repo}`;
  const violations: StopgapViolation[] = [];
  for (const marker of markers) {
    const outcome = outcomeMap.get(marker.issueNumber) ?? {
      kind: "error",
      reason: "未获取到工单查询结果",
    };
    const violation = formatOutcomeViolation(marker, outcome, repoLabel);
    if (violation !== null) {
      violations.push(violation);
    }
  }
  return violations;
}

export async function checkStopgaps(
  source: StopgapCheckSource,
): Promise<StopgapCheckResult> {
  const files = GitTrackedFilesSchema.parse(await source.listTrackedFiles());
  const markers: StopgapMarker[] = [];
  const violations: StopgapViolation[] = [];

  for (const file of files) {
    const content = await source.readTrackedFileText(file);
    if (content === null) continue;
    const scanned = scanFileContent(file, content);
    markers.push(...scanned.markers);
    violations.push(...scanned.violations);
  }

  if (markers.length > 0) {
    violations.push(...(await verifyMarkersWithGitHub(markers, source)));
  }

  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    markerCount: markers.length,
    violations,
  };
}

export function createDefaultSource(cwd: string): StopgapCheckSource {
  return {
    listTrackedFiles: () => listGitTrackedFiles(cwd),
    readTrackedFileText: (file) => readRepoTrackedFileText(cwd, file),
    resolveCredentialsAndRepo: () => resolveGitHubCredentialsAndRepo(cwd),
    lookupIssue: ({ repo, token, issueNumber }) =>
      fetchGitHubIssueStatus({ repo, token, issueNumber }),
  };
}

export function formatViolationReport(
  violations: readonly StopgapViolation[],
): string {
  return violations
    .map((v) => `${v.file}:${String(v.line)}:${String(v.column)}: ${v.message}`)
    .join("\n");
}

async function runCli(): Promise<void> {
  const result = await checkStopgaps(createDefaultSource(process.cwd()));
  if (!result.ok) {
    process.stderr.write(
      `过渡做法记号（\`${MARKER_KEYWORD}\`）检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolationReport(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `过渡做法记号（\`${MARKER_KEYWORD}\`）检查通过：已扫描 ${String(result.checkedFiles)} 个跟踪文件，核对 ${String(result.markerCount)} 处记号。\n`,
  );
}

runCliIfMain(import.meta.url, `过渡做法记号（\`${MARKER_KEYWORD}\`）检查`, runCli);

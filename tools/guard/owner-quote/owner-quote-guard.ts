import {
  extractPrePushAddedTexts,
  isZeroSha,
  resolveDefaultOwnerQuoteCacheDir,
  resolveDefaultOwnerQuoteExcludeFile,
  resolveDefaultOwnerQuoteRoots,
  type OwnerQuoteCheckResult,
  type PrePushUpdate,
} from "@orca-board/leak-scan";
import {
  openGhPublicMainSessionIfNeeded,
  openPushPublicMainSessionIfNeeded,
  scanWithOptionalPublicMainSession,
} from "./owner-quote-public-main.ts";
import {
  checkNamed,
  collectGitPushQuoteFindings,
  findMatchedLineRanges,
  formatLineRangeLabel,
  hasAnyGitAddedQuoteHit,
  isGitPushSubjectsEmpty,
  type GitPushAddedSubjects,
  type NumberedLine,
} from "./owner-quote-line-ranges.ts";
import {
  OWNER_QUOTE_PASS_ENV,
  buildGhOutboundPassScope,
  buildGitPushPassScope,
  formatOwnerQuoteGuardFailure,
  formatSafeOwnerQuoteError,
  issueOwnerQuotePass,
  verifyOwnerQuotePass,
  type OutboundPassTextPart,
  type OwnerQuoteGuardOutcome,
} from "./owner-quote-pass.ts";

export {
  OWNER_QUOTE_PASS_ENV,
  collectGitPushQuoteFindings,
  findMatchedLineRanges,
  formatOwnerQuoteGuardFailure,
  formatSafeOwnerQuoteError,
  hasAnyGitAddedQuoteHit,
  type OwnerQuoteGuardOutcome,
};

/**
 * 当调用方在测试里通过 `homeDir` 指定了临时家目录、而 `env.HOME` 未设时补齐 `HOME`，
 * 避免原话库回退读取宿主真实账号目录。
 */
function resolveOwnerQuoteEnv(
  env: Readonly<Record<string, string | undefined>>,
  homeDir?: string,
): Readonly<Record<string, string | undefined>> {
  const currentHome = env["HOME"]?.trim();
  if (homeDir !== undefined && homeDir.length > 0 && (currentHome === undefined || currentHome.length === 0)) {
    return { ...env, HOME: homeDir };
  }
  return env;
}

function scanGitAddedTextsInSession(params: {
  readonly roots: readonly string[];
  readonly cacheDir: string;
  readonly excludeFile: string;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly gitBin: string;
  readonly cwd: string;
  readonly gitEnv: Readonly<Record<string, string | undefined>>;
  readonly subjects: GitPushAddedSubjects;
}): Promise<readonly string[]> {
  return scanWithOptionalPublicMainSession({
    roots: params.roots,
    cacheDir: params.cacheDir,
    excludeFile: params.excludeFile,
    hasQuoteHit: (checkText) => hasAnyGitAddedQuoteHit(params.subjects, checkText),
    openPublicMain: () => openPushPublicMainSessionIfNeeded(params),
    collectFindings: (checkText) => collectGitPushQuoteFindings(params.subjects, checkText),
  });
}

function finalizeFindingsOutcome(params: {
  readonly findings: readonly string[];
  readonly cacheDir: string;
  readonly scope: string;
  readonly invalidPassProvided: boolean;
}): OwnerQuoteGuardOutcome {
  if (params.findings.length === 0) return { kind: "clean" };
  return {
    kind: "matched",
    findings: params.findings,
    passCode: issueOwnerQuotePass({ cacheDir: params.cacheDir, scope: params.scope }),
    invalidPassProvided: params.invalidPassProvided,
  };
}

/**
 * 在 git pre-push 阶段检查本次推送新带出去的提交说明、新增/重命名文件路径、新增改动行、分支名、标签名和附注标签是否含交办人原话。
 */
export async function checkGitPushOwnerQuotes(params: {
  readonly updates: readonly PrePushUpdate[];
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly gitBin: string;
  readonly cwd: string;
  readonly gitEnv: Readonly<Record<string, string | undefined>>;
  readonly guardEnv: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}): Promise<OwnerQuoteGuardOutcome> {
  const effectiveEnv = resolveOwnerQuoteEnv(params.guardEnv, params.homeDir);
  const cacheDir = resolveDefaultOwnerQuoteCacheDir(effectiveEnv);
  const scope = buildGitPushPassScope({
    remoteName: params.remoteName,
    remoteUrl: params.remoteUrl,
    updates: params.updates,
  });

  try {
    const passStatus = verifyOwnerQuotePass({ env: effectiveEnv, cacheDir, scope });
    if (passStatus === "valid") return { kind: "bypassed" };
    if (!params.updates.some((u) => !isZeroSha(u.localSha))) return { kind: "clean" };

    const added = await extractPrePushAddedTexts({
      updates: params.updates,
      remoteName: params.remoteName,
      remoteUrl: params.remoteUrl,
      gitBin: params.gitBin,
      cwd: params.cwd,
      env: params.gitEnv,
    });
    if (!added.ok) {
      return { kind: "error", message: `提取新增内容失败（${added.message}），不能查就不推。` };
    }
    if (isGitPushSubjectsEmpty(added)) return { kind: "clean" };

    const findings = await scanGitAddedTextsInSession({
      roots: resolveDefaultOwnerQuoteRoots(effectiveEnv),
      cacheDir,
      excludeFile: resolveDefaultOwnerQuoteExcludeFile(effectiveEnv),
      remoteName: params.remoteName,
      remoteUrl: params.remoteUrl,
      gitBin: params.gitBin,
      cwd: params.cwd,
      gitEnv: params.gitEnv,
      subjects: added,
    });
    return finalizeFindingsOutcome({
      findings,
      cacheDir,
      scope,
      invalidPassProvided: passStatus === "invalid",
    });
  } catch (err: unknown) {
    return { kind: "error", message: formatSafeOwnerQuoteError(err, "推") };
  }
}

function splitTextToNumberedLines(text: string): readonly NumberedLine[] {
  const rawLines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  return rawLines.map((lineText, idx) => ({ lineNumber: idx + 1, text: lineText }));
}

function hasAnyGhPartQuoteHit(
  parts: readonly OutboundPassTextPart[],
  checkText: (text: string) => OwnerQuoteCheckResult,
): boolean {
  for (const part of parts) {
    if (checkNamed(() => part.label, () => checkText(part.text).matched)) return true;
  }
  return parts.length > 1 && isJoinedPartsHit(parts, checkText);
}

const JOINED_PARTS_LABEL = "合并后的外发内容";

function isJoinedPartsHit(
  parts: readonly OutboundPassTextPart[],
  checkText: (text: string) => OwnerQuoteCheckResult,
): boolean {
  return checkNamed(() => JOINED_PARTS_LABEL, () => checkText(parts.map((p) => p.text).join("\n")).matched);
}

function scanGhPartsInSession(params: {
  readonly roots: readonly string[];
  readonly cacheDir: string;
  readonly excludeFile: string;
  readonly parts: readonly OutboundPassTextPart[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly targetRepo: string | undefined;
}): Promise<readonly string[]> {
  return scanWithOptionalPublicMainSession({
    roots: params.roots,
    cacheDir: params.cacheDir,
    excludeFile: params.excludeFile,
    hasQuoteHit: (checkText) => hasAnyGhPartQuoteHit(params.parts, checkText),
    openPublicMain: () => openGhPublicMainSessionIfNeeded(params),
    collectFindings: (checkText) => {
      const findings: string[] = [];
      for (const part of params.parts) {
        const ranges = checkNamed(() => part.label, () => findMatchedLineRanges(splitTextToNumberedLines(part.text), checkText));
        for (const range of ranges) {
          findings.push(`- ${part.label} ${formatLineRangeLabel(range)}`);
        }
      }
      if (findings.length === 0 && params.parts.length > 1) {
        if (isJoinedPartsHit(params.parts, checkText)) {
          findings.push(`- ${JOINED_PARTS_LABEL}`);
        }
      }
      return findings;
    },
  });
}

/**
 * 在 gh 替身外发前检查本次命令要发出去的全部文字是否含交办人原话。
 */
export async function checkGhOutboundOwnerQuotes(params: {
  readonly args: readonly string[];
  readonly parts: readonly OutboundPassTextPart[];
  readonly boundRepo?: string;
  readonly targetRepo?: string;
  readonly localGitTarget?: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}): Promise<OwnerQuoteGuardOutcome> {
  const nonEmptyParts = params.parts.filter((p) => p.text.trim().length > 0);
  if (nonEmptyParts.length === 0) return { kind: "clean" };

  const effectiveEnv = resolveOwnerQuoteEnv(params.env, params.homeDir);
  const cacheDir = resolveDefaultOwnerQuoteCacheDir(effectiveEnv);
  const scope = buildGhOutboundPassScope({
    args: params.args,
    parts: params.parts,
    ...(params.boundRepo !== undefined ? { boundRepo: params.boundRepo } : {}),
    ...(params.targetRepo !== undefined ? { targetRepo: params.targetRepo } : {}),
    ...(effectiveEnv["GH_REPO"] !== undefined ? { ghRepoEnv: effectiveEnv["GH_REPO"] } : {}),
    ...(effectiveEnv["GH_HOST"] !== undefined ? { ghHostEnv: effectiveEnv["GH_HOST"] } : {}),
    ...(params.localGitTarget !== undefined ? { localGitTarget: params.localGitTarget } : {}),
    cwd: params.cwd,
  });

  try {
    const passStatus = verifyOwnerQuotePass({ env: effectiveEnv, cacheDir, scope });
    if (passStatus === "valid") return { kind: "bypassed" };

    const findings = await scanGhPartsInSession({
      roots: resolveDefaultOwnerQuoteRoots(effectiveEnv),
      cacheDir,
      excludeFile: resolveDefaultOwnerQuoteExcludeFile(effectiveEnv),
      parts: nonEmptyParts,
      cwd: params.cwd,
      env: effectiveEnv,
      targetRepo: params.targetRepo,
    });
    return finalizeFindingsOutcome({
      findings,
      cacheDir,
      scope,
      invalidPassProvided: passStatus === "invalid",
    });
  } catch (err: unknown) {
    return { kind: "error", message: formatSafeOwnerQuoteError(err, "发") };
  }
}

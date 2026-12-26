import { open, readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError } from "../check-shared.ts";
import {
  assertValidShebangBinary,
  renderGhLauncherScript,
  renderGitLauncherScript,
  type LauncherRenderParams,
} from "../../guard/install-shims/shim-installer-render.ts";
import { computeSnapshotDigest } from "../../guard/install-shims/shim-integrity.ts";
import type { ScannedScript } from "./script-audit-scan.ts";

type ShimKind = "git" | "gh";

export type OwnShimCheckResult =
  | { readonly kind: "not_shim" }
  | { readonly kind: "valid" }
  | { readonly kind: "tampered"; readonly detail: string };

interface ShimLayout {
  readonly selfVar: string;
  readonly firstRealVar: string;
  readonly secondRealVar: string;
  readonly entrySuffix: string;
}

const SHIM_LAYOUTS: Readonly<Record<ShimKind, ShimLayout>> = {
  git: {
    selfVar: "ORCA_BOARD_GIT_SHIM",
    firstRealVar: "ORCA_BOARD_REAL_GIT",
    secondRealVar: "ORCA_BOARD_REAL_GH",
    entrySuffix: "/check-git-push.mjs",
  },
  gh: {
    selfVar: "ORCA_BOARD_GH_SHIM",
    firstRealVar: "ORCA_BOARD_REAL_GH",
    secondRealVar: "ORCA_BOARD_REAL_GIT",
    entrySuffix: "/check-outbound-github.mjs",
  },
};

/** 正常生成的替身只有几 KB；超过这个大小不再整份读进内存。 */
const MAX_SHIM_FILE_BYTES = 64 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const QUOTED_VALUE = "'(?:[^'\\0\\r\\n]|'\\\\'')*'";
const SHIM_ENV_MARKER_RE =
  /(?:^|\n)ORCA_BOARD_(?:SHIM_VERSION|SHIM_DIGEST|GIT_SHIM|GH_SHIM|REAL_GIT|REAL_GH|NODE_BIN|GITLEAKS_BIN|PRIVATE_GITLEAKS)=/u;

const ManifestSchema = z.object({ version: z.string() });

type SnapshotVerification =
  | { readonly ok: true; readonly digest: string; readonly version: string }
  | { readonly ok: false; readonly reason: string };

function buildEnvBlockRegex(layout: ShimLayout): RegExp {
  return new RegExp(
    [
      `^ORCA_BOARD_SHIM_VERSION=(${QUOTED_VALUE}) \\\\$`,
      `^ORCA_BOARD_SHIM_DIGEST=(${QUOTED_VALUE}) \\\\$`,
      `^${layout.selfVar}=(${QUOTED_VALUE}) \\\\$`,
      `^${layout.firstRealVar}=(${QUOTED_VALUE}) \\\\$`,
      `^${layout.secondRealVar}=(${QUOTED_VALUE}) \\\\$`,
      `^ORCA_BOARD_NODE_BIN=(${QUOTED_VALUE}) \\\\$`,
      `^ORCA_BOARD_GITLEAKS_BIN=(${QUOTED_VALUE}) \\\\$`,
      `^ORCA_BOARD_PRIVATE_GITLEAKS=(${QUOTED_VALUE}) \\\\$`,
      `^exec (${QUOTED_VALUE}) (${QUOTED_VALUE}) "\\$@"$`,
    ].join("\n"),
    "mu",
  );
}

const ENV_BLOCK_REGEXES: Readonly<Record<ShimKind, RegExp>> = {
  git: buildEnvBlockRegex(SHIM_LAYOUTS.git),
  gh: buildEnvBlockRegex(SHIM_LAYOUTS.gh),
};

function tampered(detail: string): OwnShimCheckResult {
  return { kind: "tampered", detail };
}

function shimKindOf(filePath: string): ShimKind | null {
  const name = basename(filePath);
  return name === "git" || name === "gh" ? name : null;
}

function unquoteShellSingle(literal: string): string {
  return literal.slice(1, -1).replaceAll("'\\''", "'");
}

function parseBashBin(
  content: string,
): { readonly ok: true; readonly bashBin: string } | { readonly ok: false; readonly reason: string } {
  const firstNewline = content.indexOf("\n");
  const firstLine = firstNewline === -1 ? content : content.slice(0, firstNewline);
  if (!firstLine.startsWith("#!")) return { ok: false, reason: "missing_shebang" };
  const bashBin = firstLine.slice(2);
  try {
    assertValidShebangBinary(bashBin);
    return { ok: true, bashBin };
  } catch {
    return { ok: false, reason: "invalid_bash_bin" };
  }
}

function extractRenderParams(
  kind: ShimKind,
  filePath: string,
  content: string,
): { readonly ok: true; readonly params: LauncherRenderParams } | { readonly ok: false; readonly detail: string } {
  const parsedBash = parseBashBin(content);
  if (!parsedBash.ok) return { ok: false, detail: "文件头的 bash 路径不对" };
  const { bashBin } = parsedBash;

  const match = ENV_BLOCK_REGEXES[kind].exec(content);
  if (match === null) return { ok: false, detail: "内容与安装脚本生成的不同" };

  const values = match.slice(1).map(unquoteShellSingle);
  const [version, digest, selfShimPath, firstReal, secondReal, nodeBin, gitleaksBin, privateConfig, , checkEntry] =
    values;
  if (
    version === undefined ||
    digest === undefined ||
    selfShimPath === undefined ||
    firstReal === undefined ||
    secondReal === undefined ||
    nodeBin === undefined ||
    gitleaksBin === undefined ||
    privateConfig === undefined ||
    checkEntry === undefined
  ) {
    return { ok: false, detail: "内容与安装脚本生成的不同" };
  }
  if (!SHA256_HEX_RE.test(digest)) return { ok: false, detail: "快照 SHA-256 格式不对" };
  const suffix = SHIM_LAYOUTS[kind].entrySuffix;
  if (!checkEntry.endsWith(suffix)) return { ok: false, detail: "快照入口路径不对" };
  const releaseDir = checkEntry.slice(0, -suffix.length);
  if (releaseDir.length === 0 || !isAbsolute(releaseDir)) return { ok: false, detail: "快照路径不对" };
  if (selfShimPath !== filePath) return { ok: false, detail: "记录的自身路径与实际位置不同" };

  return {
    ok: true,
    params: {
      version,
      digest,
      bashBin,
      nodeBin,
      realGit: kind === "git" ? firstReal : secondReal,
      realGh: kind === "git" ? secondReal : firstReal,
      gitleaksBin,
      privateConfig,
      gitShimPath: selfShimPath,
      ghShimPath: selfShimPath,
      releaseDir,
    },
  };
}

function renderExpectedLauncher(kind: ShimKind, params: LauncherRenderParams): string {
  return kind === "git" ? renderGitLauncherScript(params) : renderGhLauncherScript(params);
}

type CandidateContent =
  | { readonly kind: "ok"; readonly content: string }
  | { readonly kind: "too_large" };

async function readCandidateContent(filePath: string): Promise<CandidateContent> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SHIM_FILE_BYTES) return { kind: "too_large" };
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    return { kind: "ok", content: buffer.subarray(0, bytesRead).toString("utf8") };
  } finally {
    await handle.close();
  }
}

async function verifySnapshotDir(releaseDir: string): Promise<SnapshotVerification> {
  const digestResult = await computeSnapshotDigest(releaseDir);
  if (!digestResult.ok) return { ok: false, reason: digestResult.reason };
  try {
    const manifest = parseJson(await readFile(join(releaseDir, "manifest.json"), "utf8"), ManifestSchema);
    return { ok: true, digest: digestResult.digest, version: manifest.version };
  } catch (err: unknown) {
    return { ok: false, reason: `读取快照清单失败（${formatUnknownError(err)}）` };
  }
}

/**
 * 核对文件是不是 tools/install-shims.ts 生成、且一个字没被改过的自家 git / gh 替身。
 * 只抄了文件头注释、没有替身环境变量的脚本按普通脚本算（not_shim）；
 * 一旦带着替身字段却和重渲染结果或快照 SHA-256、版本对不上，就判成 tampered。
 */
export function createOwnShimVerifier(): (
  script: ScannedScript,
  signal?: AbortSignal,
) => Promise<OwnShimCheckResult> {
  const snapshotCache = new Map<string, Promise<SnapshotVerification>>();
  const getSnapshot = (releaseDir: string): Promise<SnapshotVerification> => {
    const cached = snapshotCache.get(releaseDir);
    if (cached !== undefined) return cached;
    const pending = verifySnapshotDir(releaseDir);
    snapshotCache.set(releaseDir, pending);
    return pending;
  };

  return async (script, signal) => {
    const kind = shimKindOf(script.path);
    if (kind === null) return { kind: "not_shim" };
    signal?.throwIfAborted();

    let loaded: CandidateContent;
    try {
      loaded = await readCandidateContent(script.path);
    } catch (err: unknown) {
      return tampered(`读取替身失败（${formatUnknownError(err)}）`);
    }
    if (loaded.kind === "too_large") {
      return SHIM_ENV_MARKER_RE.test(script.headLines.join("\n")) ? tampered("文件过大") : { kind: "not_shim" };
    }
    const { content } = loaded;
    if (!SHIM_ENV_MARKER_RE.test(content)) return { kind: "not_shim" };

    const extracted = extractRenderParams(kind, script.path, content);
    if (!extracted.ok) return tampered(extracted.detail);
    if (content !== renderExpectedLauncher(kind, extracted.params)) {
      return tampered("内容与安装脚本生成的不同");
    }

    signal?.throwIfAborted();
    const snapshot = await getSnapshot(extracted.params.releaseDir);
    if (!snapshot.ok) return tampered(snapshot.reason);
    if (snapshot.digest !== extracted.params.digest) return tampered("快照摘要对不上");
    if (snapshot.version !== extracted.params.version) return tampered("快照版本对不上");
    return { kind: "valid" };
  };
}

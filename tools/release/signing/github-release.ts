import { createHash, timingSafeEqual, verify } from "node:crypto";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_SIGNATURE_FILENAME,
  RELEASE_TARGETS,
  ReleaseManifestSchema,
  ReleaseSignatureFileSchema,
  buildReleaseSigningPayload,
  formatReleaseArchiveFilename,
  parseJson,
  serializeReleaseManifest,
} from "@orca-board/contract";
import { z } from "zod";
import type { ParsedEd25519PublicKey } from "./crypto.ts";
import {
  readGitFileAtCommit,
  resolveGitCommitSha,
  verifyCommitOnMainBranch,
} from "../packaging/git-ops.ts";
import {
  RELEASE_INSTALL_SCRIPT_FILENAME,
  RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME,
} from "../packaging/install-script.ts";

export { readGitFileAtCommit, resolveGitCommitSha, verifyCommitOnMainBranch };

const MAX_RELEASE_PAGES = 100;
const LINK_NEXT_RE = /<([^>]+)>;\s*rel="next"/u;

const GitHubReleaseAssetSchema = z.object({
  name: z.string(),
  browser_download_url: z.url(),
});

const GitHubReleaseSummarySchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(GitHubReleaseAssetSchema),
});

export type GitHubReleaseSummary = z.infer<typeof GitHubReleaseSummarySchema>;

const GitHubReleasesListSchema = z.array(GitHubReleaseSummarySchema);

function buildGitHubHeaders(token?: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "orca-board-release-tool",
    ...(token !== undefined && token.length > 0
      ? { Authorization: `Bearer ${token}` }
      : {}),
  };
}

function parseNextPageUrl(linkHeader: string | null): string | null {
  if (linkHeader === null) return null;
  const match = LINK_NEXT_RE.exec(linkHeader);
  const nextUrl = match?.[1];
  if (nextUrl === undefined) return null;
  const parsed = new URL(nextUrl);
  if (parsed.origin !== "https://api.github.com") {
    throw new Error(
      `GitHub Releases 分页链接指向非官方域名（${parsed.origin}），已拒绝。`,
    );
  }
  return nextUrl;
}

export async function listAllGitHubReleases(options: {
  readonly repo: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<readonly GitHubReleaseSummary[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers = buildGitHubHeaders(options.token);
  const allReleases: GitHubReleaseSummary[] = [];
  let nextUrl: string | null =
    `https://api.github.com/repos/${options.repo}/releases?per_page=100&page=1`;
  let pageCount = 0;

  while (nextUrl !== null) {
    pageCount += 1;
    if (pageCount > MAX_RELEASE_PAGES) {
      throw new Error(
        `GitHub Releases 超过 ${String(MAX_RELEASE_PAGES)} 页上限，无法安全遍历。`,
      );
    }
    const resp = await fetchFn(nextUrl, { headers });
    if (!resp.ok) {
      throw new Error(
        `查询 GitHub Releases 列表失败（HTTP ${String(resp.status)} ${resp.statusText}）。`,
      );
    }
    const pageItems = parseJson(await resp.text(), GitHubReleasesListSchema);
    allReleases.push(...pageItems);
    const linkedNext = parseNextPageUrl(resp.headers.get("link"));
    nextUrl =
      linkedNext ??
      (pageItems.length === 100
        ? `https://api.github.com/repos/${options.repo}/releases?per_page=100&page=${String(pageCount + 1)}`
        : null);
  }
  return allReleases;
}

function hexEqual(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, "hex");
  const bBuf = Buffer.from(bHex, "hex");
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

async function fetchReleaseTextAsset(
  fetchFn: typeof fetch,
  url: string,
  label: string,
): Promise<string> {
  const resp = await fetchFn(url, {
    headers: { "User-Agent": "orca-board-release-tool" },
  });
  if (!resp.ok) {
    throw new Error(`读取 ${label} 失败（HTTP ${String(resp.status)}）。`);
  }
  return resp.text();
}

async function verifyPublishedReleaseSeq(params: {
  readonly release: GitHubReleaseSummary;
  readonly fetchFn: typeof fetch;
  readonly pinnedPublicKey?: ParsedEd25519PublicKey;
}): Promise<number> {
  const manifestAsset = params.release.assets.find(
    (a) => a.name === RELEASE_MANIFEST_FILENAME,
  );
  if (manifestAsset === undefined) {
    throw new Error(
      `已公开版本 ${params.release.tag_name} 缺少 ${RELEASE_MANIFEST_FILENAME}，远端发布状态异常，已拒绝继续。`,
    );
  }
  const sigAsset = params.release.assets.find(
    (a) => a.name === RELEASE_SIGNATURE_FILENAME,
  );
  if (sigAsset === undefined) {
    throw new Error(
      `已公开版本 ${params.release.tag_name} 缺少 ${RELEASE_SIGNATURE_FILENAME}，存在未盖章公开版本，已拒绝继续。`,
    );
  }
  const manifestText = await fetchReleaseTextAsset(
    params.fetchFn,
    manifestAsset.browser_download_url,
    `${params.release.tag_name}/${RELEASE_MANIFEST_FILENAME}`,
  );
  const manifest = parseJson(manifestText, ReleaseManifestSchema);
  if (manifestText !== serializeReleaseManifest(manifest)) {
    throw new Error(
      `已公开版本 ${params.release.tag_name} 的 ${RELEASE_MANIFEST_FILENAME} 不是规范格式，已拒绝继续。`,
    );
  }
  const sigText = await fetchReleaseTextAsset(
    params.fetchFn,
    sigAsset.browser_download_url,
    `${params.release.tag_name}/${RELEASE_SIGNATURE_FILENAME}`,
  );
  const sig = parseJson(sigText, ReleaseSignatureFileSchema);
  const actualSha = createHash("sha256").update(manifestText, "utf8").digest("hex");
  if (!hexEqual(sig.manifestSha256, actualSha)) {
    throw new Error(
      `已公开版本 ${params.release.tag_name} 的签名摘要与清单不一致，已拒绝继续。`,
    );
  }
  if (
    params.pinnedPublicKey !== undefined &&
    hexEqual(sig.keyFingerprint, params.pinnedPublicKey.fingerprintHex)
  ) {
    const payload = Buffer.from(buildReleaseSigningPayload(manifestText), "utf8");
    const sigBytes = Buffer.from(sig.signatureBase64, "base64");
    if (!verify(null, payload, params.pinnedPublicKey.keyObject, sigBytes)) {
      throw new Error(
        `已公开版本 ${params.release.tag_name} 的 Ed25519 签名校验失败，远端可能被篡改，已拒绝继续。`,
      );
    }
  }
  return manifest.releaseSeq;
}

export interface FindHighestSeqOptions {
  readonly repo: string;
  readonly token?: string;
  readonly pinnedPublicKey?: ParsedEd25519PublicKey;
  readonly releases?: readonly GitHubReleaseSummary[];
  readonly fetchImpl?: typeof fetch;
}

export async function findHighestPublishedReleaseSeq(
  options: FindHighestSeqOptions,
): Promise<number> {
  const fetchFn = options.fetchImpl ?? fetch;
  const releases =
    options.releases ??
    (await listAllGitHubReleases({
      repo: options.repo,
      ...(options.token !== undefined ? { token: options.token } : {}),
      fetchImpl: fetchFn,
    }));
  let highestSeq = 0;
  for (const release of releases) {
    if (release.draft) continue;
    const seq = await verifyPublishedReleaseSeq({
      release,
      fetchFn,
      ...(options.pinnedPublicKey !== undefined
        ? { pinnedPublicKey: options.pinnedPublicKey }
        : {}),
    });
    if (seq > highestSeq) {
      highestSeq = seq;
    }
  }
  return highestSeq;
}

export function assertTargetDraftReleaseReady(params: {
  readonly releases: readonly GitHubReleaseSummary[];
  readonly tag: string;
  readonly version: string;
}): GitHubReleaseSummary {
  const matches = params.releases.filter((r) => r.tag_name === params.tag);
  if (matches.length === 0) {
    throw new Error(
      `未找到标签 ${params.tag} 对应的草稿 Release（draft: true），请先确认发版工作流已成功创建草稿。`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `标签 ${params.tag} 匹配到 ${String(matches.length)} 个 Release（状态异常），已拒绝盖章。`,
    );
  }
  const target = matches[0];
  if (target === undefined || !target.draft) {
    throw new Error(
      `标签 ${params.tag} 对应的 Release 已经处于公开状态（draft: false），可能已被提前公开或已发过版，已拒绝盖章。`,
    );
  }
  const assetNames = new Set(target.assets.map((a) => a.name));
  for (const existingSig of [
    RELEASE_SIGNATURE_FILENAME,
    RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME,
  ]) {
    if (assetNames.has(existingSig)) {
      throw new Error(
        `草稿 Release ${params.tag} 已存在 ${existingSig}（状态异常），已拒绝重复盖章。`,
      );
    }
  }
  const requiredAssets = [
    RELEASE_MANIFEST_FILENAME,
    RELEASE_CHECKSUMS_FILENAME,
    RELEASE_INSTALL_SCRIPT_FILENAME,
    ...RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename(params.version, t)),
  ];
  for (const name of requiredAssets) {
    if (!assetNames.has(name)) {
      throw new Error(
        `草稿 Release ${params.tag} 缺少必需产物 ${name}，已拒绝盖章。`,
      );
    }
  }
  return target;
}

import { captureReadOnlyGitBuffer, captureReadOnlyGitText, formatGitFailure } from "./git-command.ts";
import type {
  ExtractedGitTag,
  GitRangeCtx,
  GitRangeExtractFailure,
  GitTagInput,
} from "./git-range-entries.ts";
import {
  formatRefToken,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "../shared/types.ts";

const TAG_OBJECT_LINE_RE = /^object ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/imu;

/** One reading of a commit or tag object. */
export interface GitObjectView {
  readonly text: string;
  readonly header: string;
  readonly body: string;
}

/**
 * `views[0]` is the text as the object's own encoding header says. That header may be
 * wrong without any decoding error, so whenever reading the same bytes as UTF-8 gives
 * something else, that reading follows as `views[1]` and has to be checked as well.
 */
type GitObjectText =
  | { readonly ok: true; readonly views: readonly [GitObjectView, ...GitObjectView[]] }
  | { readonly ok: false; readonly reason: string };

const HEADER_END = "\n\n";
const ENCODING_PREFIX = "encoding ";

function toView(text: string): GitObjectView {
  const end = text.indexOf(HEADER_END);
  return end === -1
    ? { text, header: text, body: "" }
    : { text, header: text.slice(0, end), body: text.slice(end + HEADER_END.length) };
}

function createStrictDecoder(label: string): TextDecoder | null {
  try {
    return new TextDecoder(label, { fatal: true });
  } catch (err: unknown) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

function decodeStrictly(decoder: TextDecoder, bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch (err: unknown) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

function readEncodingHeader(bytes: Buffer): string | undefined {
  return toView(bytes.toString("latin1"))
    .header.split("\n")
    .find((line) => line.startsWith(ENCODING_PREFIX))
    ?.slice(ENCODING_PREFIX.length)
    .trim();
}

/**
 * Decodes the raw bytes of a commit or tag object. Anything that cannot be decoded is
 * reported, never replaced by a lossy text: a check that cannot read must not say clean.
 * Reasons never quote the object, not even the encoding name it claims.
 */
export function decodeGitObjectText(bytes: Buffer): GitObjectText {
  const marker = readEncodingHeader(bytes);
  const decoder = createStrictDecoder(marker ?? "utf-8");
  if (decoder === null) return { ok: false, reason: "its encoding header names an unknown encoding" };
  // Git keeps the header lines in ASCII, so an encoding that reads ASCII differently (UTF-16) cannot be right.
  if (marker !== undefined && decodeStrictly(decoder, Buffer.from(marker, "latin1")) !== marker) {
    return { ok: false, reason: "its encoding header names an encoding that git objects cannot be in" };
  }
  const text = decodeStrictly(decoder, bytes);
  if (text === null) {
    return {
      ok: false,
      reason:
        marker === undefined
          ? "it has no encoding header and is not valid UTF-8"
          : "its bytes do not match its encoding header",
    };
  }
  const asUtf8 = bytes.toString("utf8");
  return { ok: true, views: asUtf8 === text ? [toView(text)] : [toView(text), toView(asUtf8)] };
}

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * Reads who a header names in `role`. A malformed line is never cut short: what precedes
 * the first `<` is the name, everything from there to the last `>` is the email.
 */
export function readGitIdentity(header: string, role: "author" | "committer" | "tagger"): GitIdentity {
  const prefix = `${role} `;
  const value = header
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
    .join(" ");
  const open = value.indexOf("<");
  const close = value.lastIndexOf(">");
  return open === -1 || close < open
    ? { name: value.trim(), email: "" }
    : { name: value.slice(0, open).trim(), email: value.slice(open + 1, close) };
}

export type GitObjectViews = Extract<GitObjectText, { readonly ok: true }>["views"];

function splitBatchObjects(
  output: Buffer,
  type: "commit" | "tag",
  shas: readonly string[],
): { readonly ok: true; readonly objects: readonly Buffer[] } | { readonly ok: false; readonly message: string } {
  const objects: Buffer[] = [];
  let offset = 0;
  for (const sha of shas) {
    const lineEnd = output.indexOf("\n", offset);
    const [, foundType, size] = output.toString("latin1", offset, Math.max(lineEnd, offset)).split(" ");
    const start = lineEnd + 1;
    const end = start + Number(size);
    if (foundType !== type || !Number.isSafeInteger(end) || end >= output.length) {
      return { ok: false, message: `git cat-file --batch did not return ${type} ${sha.slice(0, 8)}` };
    }
    objects.push(output.subarray(start, end));
    offset = end + 1;
  }
  return { ok: true, objects };
}

/**
 * Reads commit or tag objects, in the order asked, with a single git process. The bytes
 * come from the object itself, so no i18n setting of the repository can re-encode them.
 * One object that cannot be decoded fails the whole read.
 */
export async function readGitObjectViews(
  ctx: GitRangeCtx,
  type: "commit" | "tag",
  shas: readonly string[],
): Promise<
  | { readonly ok: true; readonly objects: readonly GitObjectViews[] }
  | { readonly ok: false; readonly message: string }
> {
  if (shas.length === 0) return { ok: true, objects: [] };
  const res = await captureReadOnlyGitBuffer(ctx.gitBin, ["cat-file", "--batch"], ctx.cwd, ctx.env, {
    stdin: `${shas.join("\n")}\n`,
  });
  if (res.exitCode !== 0) {
    return { ok: false, message: formatGitFailure("git cat-file --batch", res.exitCode, res.stderr) };
  }
  const split = splitBatchObjects(res.stdout, type, shas);
  if (!split.ok) return split;
  const objects: GitObjectViews[] = [];
  for (const [idx, bytes] of split.objects.entries()) {
    const decoded = decodeGitObjectText(bytes);
    if (!decoded.ok) {
      const shortSha = (shas[idx] ?? "").slice(0, 8);
      return { ok: false, message: `cannot decode the text of ${type} ${shortSha}: ${decoded.reason}` };
    }
    objects.push(decoded.views);
  }
  return { ok: true, objects };
}

/** Reads one annotated tag; `text` holds every reading of it, `targetSha` what it points at. */
export async function readAnnotatedTag(
  ctx: GitRangeCtx,
  sha: string,
): Promise<
  | {
      readonly ok: true;
      readonly views: GitObjectViews;
      readonly text: string;
      readonly targetSha: string | null;
    }
  | { readonly ok: false; readonly message: string }
> {
  const res = await readGitObjectViews(ctx, "tag", [sha]);
  if (!res.ok) return res;
  const views = res.objects[0];
  if (views === undefined) return { ok: false, message: `git cat-file --batch did not return tag ${sha.slice(0, 8)}` };
  return {
    ok: true,
    views,
    text: views.map((view) => view.text).join("\n"),
    targetSha: TAG_OBJECT_LINE_RE.exec(views[0].header)?.[1] ?? null,
  };
}

function appendRefNameVirtualFile(
  refNames: readonly string[],
  virtualFiles: ScanVirtualFile[],
): void {
  const seen = new Set<string>();
  const lines: ScanSourceLine[] = [];
  let idx = 0;
  for (const refName of refNames) {
    if (refName.length === 0 || seen.has(refName)) continue;
    seen.add(refName);
    idx += 1;
    lines.push({
      location: `ref #${String(idx)} (${formatRefToken(refName)}) name`,
      text: refName,
      isPath: true,
    });
  }
  if (lines.length > 0) {
    virtualFiles.push({
      locationPrefix: "ref names",
      safeLocationPrefix: "ref names",
      lines,
    });
  }
}

async function peelSingleTagChain(params: {
  readonly ctx: GitRangeCtx;
  readonly input: GitTagInput;
  readonly seenTagShas: Set<string>;
  readonly tags: ExtractedGitTag[];
  readonly virtualFiles: ScanVirtualFile[];
}): Promise<GitRangeExtractFailure | null> {
  const { ctx, input, seenTagShas, tags, virtualFiles } = params;
  const refToken = formatRefToken(input.refName);
  let currentSha = input.sha;
  let typeRes = await captureReadOnlyGitText(ctx.gitBin, ["cat-file", "-t", currentSha], ctx.cwd, ctx.env);
  if (typeRes.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git cat-file -t", typeRes.exitCode, typeRes.stderr),
    };
  }

  while (typeRes.stdout.trim() === "tag") {
    const tag = await readAnnotatedTag(ctx, currentSha);
    if (!tag.ok) return { ok: false, code: "git_error", message: tag.message };
    if (!seenTagShas.has(currentSha)) {
      seenTagShas.add(currentSha);
      tags.push({ refName: input.refName, sha: currentSha, content: tag.text });
      const shortSha = currentSha.slice(0, 8);
      const prefix = `tag (${shortSha}, ${refToken})`;
      virtualFiles.push({
        locationPrefix: prefix,
        safeLocationPrefix: prefix,
        lines: tag.text.split("\n").map((text, idx) => ({
          location: `${prefix} line ${String(idx + 1)}`,
          text,
        })),
      });
    }
    if (tag.targetSha === null || tag.targetSha === currentSha) break;
    currentSha = tag.targetSha;
    typeRes = await captureReadOnlyGitText(ctx.gitBin, ["cat-file", "-t", currentSha], ctx.cwd, ctx.env);
    if (typeRes.exitCode !== 0) {
      return {
        ok: false,
        code: "git_error",
        message: formatGitFailure("git cat-file -t", typeRes.exitCode, typeRes.stderr),
      };
    }
  }
  return null;
}

export async function extractRequestedTagsAndRefs(
  ctx: GitRangeCtx,
  tagInputs: readonly GitTagInput[],
  extraRefNames: readonly string[],
  virtualFiles: ScanVirtualFile[],
): Promise<
  | { readonly ok: true; readonly tags: readonly ExtractedGitTag[] }
  | GitRangeExtractFailure
> {
  const allRefs = [...extraRefNames, ...tagInputs.map((t) => t.refName)];
  appendRefNameVirtualFile(allRefs, virtualFiles);

  const tags: ExtractedGitTag[] = [];
  const seenTagShas = new Set<string>();
  for (const input of tagInputs) {
    const err = await peelSingleTagChain({ ctx, input, seenTagShas, tags, virtualFiles });
    if (err !== null) return err;
  }
  return { ok: true, tags };
}

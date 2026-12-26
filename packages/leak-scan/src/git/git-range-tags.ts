import { decodeLabeledText } from "../shared/binary-text.ts";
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
const MAX_BLOB_BATCH_BYTES = 64 * 1024 * 1024;

/** One reading of a commit or tag object. */
export interface GitObjectView {
  readonly text: string;
  readonly header: string;
  readonly body: string;
}

/** Every reading of one object that has to be checked; the first follows its own encoding header. */
export type GitObjectViews = readonly [GitObjectView, ...GitObjectView[]];

const HEADER_END = "\n\n";
const ENCODING_PREFIX = "encoding ";

function toView(text: string): GitObjectView {
  const end = text.indexOf(HEADER_END);
  return end === -1
    ? { text, header: text, body: "" }
    : { text, header: text.slice(0, end), body: text.slice(end + HEADER_END.length) };
}

function readEncodingHeader(bytes: Buffer): string | undefined {
  return toView(bytes.toString("latin1"))
    .header.split("\n")
    .find((line) => line.startsWith(ENCODING_PREFIX))
    ?.slice(ENCODING_PREFIX.length)
    .trim();
}

const UNREADABLE_MARKED = {
  unknown_encoding: "its encoding header names an unknown encoding",
  not_ascii_compatible: "its encoding header names an encoding that git objects cannot be in",
  mismatch: "its bytes do not match its encoding header",
} as const;

/**
 * Decodes the raw bytes of a commit or tag object. Anything that cannot be decoded is
 * reported, never replaced by a lossy text: a check that cannot read must not say clean.
 * Reasons never quote the object, not even the encoding name it claims.
 */
export function decodeGitObjectText(
  bytes: Buffer,
): { readonly ok: true; readonly views: GitObjectViews } | { readonly ok: false; readonly reason: string } {
  const marker = readEncodingHeader(bytes);
  const decoded = decodeLabeledText(bytes, marker);
  if (!decoded.ok) {
    return {
      ok: false,
      reason:
        marker === undefined
          ? "it has no encoding header and is not valid UTF-8"
          : UNREADABLE_MARKED[decoded.reason],
    };
  }
  const [main, ...others] = decoded.readings;
  return { ok: true, views: [toView(main), ...others.map(toView)] };
}

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * Reads who a header names in `role`. What precedes the first `<` is the name, everything
 * from there to the last `>` is the email, even when a malformed line has more brackets.
 * What follows the last `>`, normally the date, is left out.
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

/** What a commit or tag says, as the lists for the check hold it. */
export interface ObjectTexts {
  /** The object's own reading of its message. */
  readonly message: string;
  /** What git printed for it, unchanged, and the object's other readings; each checked on its own. */
  readonly otherMessages?: readonly string[];
  /** Author and committer, or tagger, each as `Name <email>`. */
  readonly people?: readonly string[];
}

export function readObjectTexts(
  views: readonly GitObjectView[],
  printed: string,
  roles: readonly ("author" | "committer" | "tagger")[],
): Required<ObjectTexts> {
  const people = views.flatMap(({ header }) =>
    roles
      .map((role) => readGitIdentity(header, role))
      .filter(({ name, email }) => name.length > 0 || email.length > 0)
      .map(({ name, email }) => `${name} <${email}>`),
  );
  const [own, ...others] = views;
  return {
    message: own?.body ?? printed,
    otherMessages: [printed, ...others.map((view) => view.body)],
    people,
  };
}

/**
 * Splits `git cat-file --batch` output. The type and the length of every object are checked:
 * output that is cut short or out of step must never pass for fewer objects to look at.
 */
export function splitBatchObjects(
  output: Buffer,
  type: "commit" | "tag" | "blob",
  shas: readonly string[],
): { readonly ok: true; readonly objects: readonly Buffer[] } | { readonly ok: false; readonly message: string } {
  const objects: Buffer[] = [];
  let offset = 0;
  for (const sha of shas) {
    const lineEnd = output.indexOf("\n", offset);
    if (lineEnd === -1) {
      return { ok: false, message: `git cat-file --batch did not return ${type} ${sha.slice(0, 8)}` };
    }
    const header = output.toString("latin1", offset, lineEnd);
    const parts = header.split(" ");
    const foundSha = parts[0];
    const foundType = parts[1];
    const sizeText = parts[2];
    const parsedSize =
      sizeText !== undefined && /^\d+$/u.test(sizeText) ? Number(sizeText) : Number.NaN;
    if (
      parts.length !== 3 ||
      foundSha !== sha ||
      foundType !== type ||
      !Number.isSafeInteger(parsedSize)
    ) {
      return { ok: false, message: `git cat-file --batch did not return ${type} ${sha.slice(0, 8)}` };
    }
    const start = lineEnd + 1;
    const end = start + parsedSize;
    if (!Number.isSafeInteger(end) || end >= output.length || output[end] !== 0x0a) {
      return { ok: false, message: `git cat-file --batch did not return ${type} ${sha.slice(0, 8)}` };
    }
    objects.push(output.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== output.length) {
    return {
      ok: false,
      message: `git cat-file --batch returned unexpected trailing output (${String(output.length - offset)} bytes)`,
    };
  }
  return { ok: true, objects };
}

function groupBlobsByByteBudget(
  blobShas: readonly string[],
  blobSizes: ReadonlyMap<string, number>,
): readonly (readonly string[])[] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const sha of blobShas) {
    const size = blobSizes.get(sha) ?? 0;
    if (current.length > 0 && currentBytes + size > MAX_BLOB_BATCH_BYTES) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(sha);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function readBlobsInBatches(
  ctx: GitRangeCtx,
  blobShas: readonly string[],
  blobSizes: ReadonlyMap<string, number>,
  blobCache: Map<string, Buffer>,
): Promise<GitRangeExtractFailure | null> {
  const pending = blobShas.filter((sha) => !blobCache.has(sha));
  if (pending.length === 0) return null;
  for (const batch of groupBlobsByByteBudget(pending, blobSizes)) {
    const res = await captureReadOnlyGitBuffer(
      ctx.gitBin,
      ["cat-file", "--batch"],
      ctx.cwd,
      ctx.env,
      { stdin: `${batch.join("\n")}\n` },
    );
    if (res.exitCode !== 0) {
      return {
        ok: false,
        code: "git_error",
        message: formatGitFailure("git cat-file --batch", res.exitCode, res.stderr),
      };
    }
    const split = splitBatchObjects(res.stdout, "blob", batch);
    if (!split.ok) return { ok: false, code: "git_error", message: split.message };
    for (const [idx, sha] of batch.entries()) {
      const bytes = split.objects[idx];
      const expectedSize = blobSizes.get(sha);
      if (bytes === undefined || (expectedSize !== undefined && bytes.length !== expectedSize)) {
        return {
          ok: false,
          code: "git_error",
          message: `git cat-file --batch size mismatch for blob ${sha.slice(0, 8)}`,
        };
      }
      blobCache.set(sha, bytes);
    }
  }
  return null;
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

export function parseTagTargetSha(tagContent: string): string | null {
  const match = TAG_OBJECT_LINE_RE.exec(tagContent);
  return match?.[1] ?? null;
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

function buildTagVirtualFile(prefix: string, text: string): ScanVirtualFile {
  return {
    locationPrefix: prefix,
    safeLocationPrefix: prefix,
    lines: text.split("\n").map((line, idx) => ({ location: `${prefix} line ${String(idx + 1)}`, text: line })),
  };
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
    const tagRes = await captureReadOnlyGitText(ctx.gitBin, ["cat-file", "tag", currentSha], ctx.cwd, ctx.env);
    if (tagRes.exitCode !== 0) {
      return {
        ok: false,
        code: "git_error",
        message: formatGitFailure("git cat-file tag", tagRes.exitCode, tagRes.stderr),
      };
    }
    if (!seenTagShas.has(currentSha)) {
      seenTagShas.add(currentSha);
      tags.push({ refName: input.refName, sha: currentSha, content: tagRes.stdout });
      const shortSha = currentSha.slice(0, 8);
      const prefix = `tag (${shortSha}, ${refToken})`;
      virtualFiles.push(buildTagVirtualFile(prefix, tagRes.stdout));
      // Appended: what the object says by its own encoding, each reading as a file of its own.
      const read = await readGitObjectViews(ctx, "tag", [currentSha]);
      if (!read.ok) return { ok: false, code: "git_error", message: read.message };
      virtualFiles.push(...read.objects.flat().map((view) => buildTagVirtualFile(prefix, view.text)));
    }
    const nextSha = parseTagTargetSha(tagRes.stdout);
    if (nextSha === null || nextSha === currentSha) break;
    currentSha = nextSha;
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

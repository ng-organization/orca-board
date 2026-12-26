import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { extractComments } from "./comment-extract.ts";
import {
  buildLineStartOffsets,
  makeExtractedComment,
  sortAndDedupeComments,
} from "./comment-extract-shared.ts";
import type { ExtractedComment } from "./comment-types.ts";

export { createTempGitRepo, type TempGitRepo } from "./comments.acceptance-test-fixture.ts";

const CLI_SCRIPT_PATH = resolve(import.meta.dirname, "comment-cleanup-diff.ts");

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runCommentCleanupCli(
  args: readonly string[],
  cwd?: string,
): Promise<CliRunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI_SCRIPT_PATH, ...args],
      {
        cwd: cwd ?? process.cwd(),
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        const exitCode =
          error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolvePromise({
          exitCode,
          stdout,
          stderr,
        });
      },
    );
  });
}

export interface TempDirHandle {
  readonly root: string;
  readonly write: (relPath: string, content: string) => Promise<string>;
  readonly cleanup: () => Promise<void>;
}

export async function createTempDir(): Promise<TempDirHandle> {
  const root = await mkdtemp(join(tmpdir(), "orca-comment-cleanup-diff-"));
  const write = async (relPath: string, content: string): Promise<string> => {
    const fullPath = join(root, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
    return fullPath;
  };
  return {
    root,
    write,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export function createPoisonedCommentExtractor(
  oldContent: string,
  falseCommentSnippet: string,
): (filePath: string, content: string) => readonly ExtractedComment[] {
  return (filePath: string, content: string): readonly ExtractedComment[] => {
    const realComments = extractComments(filePath, content);
    if (content !== oldContent) {
      return realComments;
    }
    const startOffset = content.indexOf(falseCommentSnippet);
    if (startOffset < 0) {
      throw new Error(`Snippet not found in oldContent: ${falseCommentSnippet}`);
    }
    const endOffset = startOffset + falseCommentSnippet.length;
    const lineStarts = buildLineStartOffsets(content);
    const fakeComment = makeExtractedComment(content, lineStarts, startOffset, endOffset);
    const nonOverlapping = realComments.filter(
      (comment) => comment.endOffset <= startOffset || comment.startOffset >= endOffset,
    );
    return sortAndDedupeComments([...nonOverlapping, fakeComment]);
  };
}
